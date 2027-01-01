import { type AnyNode, type AnyNodeId, getLevelElevations } from '@pascal-app/core'
import { usageShapes } from '@pascal-app/core/usage-field'

export type NodesRecord = Record<AnyNodeId, AnyNode>
type Ring = readonly (readonly [number, number])[]

/** A flat solid (`SolidPlate`) as a message: over the floor of its level, and thick enough to see. */
export type SdfPlate = {
  id: string
  levelId: string
  outer: Ring
  holes: readonly Ring[]
  low: number
  high: number
  /** Its outline is that of the floor, less what goes through it. */
  floor: boolean
  pool: boolean
}

/** What `readKinds` read of the kinds of a scene. */
export type KindReadings = {
  /** The plants, which leave no box. */
  foliage: readonly string[]
  plates: readonly SdfPlate[]
}

/** Structural occluder vs movable/furniture prop vs stair tread (quota-capped). */
export const BOX_CATEGORY_STRUCTURAL = 0
export const BOX_CATEGORY_PROP = 1
export const BOX_CATEGORY_STAIR = 2
export const BOX_FLAG_POOL = 1

export const RAW_BOX_STRIDE = 10

export type RawBoxBatch = {
  /** Packed stride-10 floats: [cx, cy, cz, cos, ex, ey, ez, sin, category, flags]. */
  data: Float32Array
  /** Per-box source nodeId (same length as box count). */
  nodeIds: string[]
  /** Number of raw strips emitted before merging co-aligned strips. */
  rawStripCount: number
  /** Number of boxes after merging. */
  boxCount: number
}

type LocalStrip = {
  u0: number
  u1: number
  v0: number
  v1: number
}

// Sweep outer ring and holes in the longest edge's local frame, then merge
// adjacent collinear strips so walls/slabs/ceilings stay compact within box quotas.
function extractLocalStrips(
  outer: Ring,
  holes: readonly Ring[],
  minWidth: number,
  minArea: number,
): { cos: number; sin: number; strips: LocalStrip[]; rawCount: number } | null {
  let length = 0
  let c = 1
  let s = 0
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i]!
    const b = outer[(i + 1) % outer.length]!
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const len = Math.hypot(dx, dz)
    if (len > length) {
      length = len
      c = dx / len
      s = dz / len
    }
  }
  if (length < 0.02) return null

  const rings = [outer, ...holes].map((ring) =>
    ring.map(([x, z]) => [x * c + z * s, z * c - x * s] as const),
  )
  const cuts = rings.flatMap((ring) => ring.map((p) => p[1])).sort((a, b) => a - b)
  if (cuts.length < 2) return null

  const raw: LocalStrip[] = []
  let bottom = cuts[0]!
  for (let i = 1; i < cuts.length; i++) {
    const top = cuts[i]!
    if (top - bottom < 0.008) continue
    const mid = (top + bottom) * 0.5
    const hits: number[] = []
    for (const ring of rings) {
      for (let j = 0; j < ring.length; j++) {
        const a = ring[j]!
        const b = ring[(j + 1) % ring.length]!
        if (a[1] > mid !== b[1] > mid) {
          hits.push(a[0] + ((b[0] - a[0]) * (mid - a[1])) / (b[1] - a[1]))
        }
      }
    }
    hits.sort((a, b) => a - b)
    for (let j = 1; j < hits.length; j += 2) {
      const u0 = hits[j - 1]!
      const u1 = hits[j]!
      const w = u1 - u0
      const d = top - bottom
      if (w < minWidth || w * d < minArea) continue
      raw.push({ u0, u1, v0: bottom, v1: top })
    }
    bottom = top
  }
  if (!raw.length) return null

  // Pass 1: merge strips sharing the exact same (u0, u1) span touching along v.
  const mergedV: LocalStrip[] = []
  const byU = [...raw].sort((a, b) => a.u0 - b.u0 || a.u1 - b.u1 || a.v0 - b.v0)
  for (const st of byU) {
    const prev = mergedV[mergedV.length - 1]
    if (
      prev &&
      Math.abs(prev.u0 - st.u0) <= 0.004 &&
      Math.abs(prev.u1 - st.u1) <= 0.004 &&
      st.v0 <= prev.v1 + 0.015
    ) {
      prev.v1 = Math.max(prev.v1, st.v1)
    } else {
      mergedV.push({ ...st })
    }
  }

  // Pass 2: merge strips sharing the exact same (v0, v1) span touching along u.
  const merged: LocalStrip[] = []
  const byV = mergedV.sort((a, b) => a.v0 - b.v0 || a.v1 - b.v1 || a.u0 - b.u0)
  for (const st of byV) {
    const prev = merged[merged.length - 1]
    if (
      prev &&
      Math.abs(prev.v0 - st.v0) <= 0.004 &&
      Math.abs(prev.v1 - st.v1) <= 0.004 &&
      st.u0 <= prev.u1 + 0.015
    ) {
      prev.u1 = Math.max(prev.u1, st.u1)
    } else {
      merged.push(st)
    }
  }

  return { cos: c, sin: s, strips: merged, rawCount: raw.length }
}

/**
 * Pure, DOM/Three-free extraction of SDF oriented boxes from the scene document.
 * Designed to execute inside `ultra-sdf.worker.ts` (zero main-thread blocking). No kind is
 * registered there: `kinds` holds what `readKinds` read on the main thread.
 */
export function extractRawBoxes(nodes: NodesRecord, kinds: KindReadings): RawBoxBatch {
  const plants = new Set(kinds.foliage)
  const floats: number[] = []
  const nodeIds: string[] = []
  let rawStripCount = 0

  const elevations = getLevelElevations(nodes)
  const { levels } = usageShapes(nodes)

  const floorPlates = new Map<string, SdfPlate>()
  const plates = new Map<string, SdfPlate[]>()
  for (const plate of kinds.plates) {
    if (plate.floor) {
      floorPlates.set(plate.id, plate)
      continue
    }
    const list = plates.get(plate.levelId) ?? []
    list.push(plate)
    plates.set(plate.levelId, list)
  }

  for (const { levelId, floors, prisms } of levels) {
    const level = nodes[levelId as AnyNodeId]
    const building = level?.parentId ? nodes[level.parentId as AnyNodeId] : undefined
    if (level?.visible === false || building?.visible === false) continue

    const site = building?.type === 'building' ? building : undefined
    const [tx, ty, tz] = site?.position ?? [0, 0, 0]
    const angle = -(site?.rotation[1] ?? 0)
    const ca = Math.cos(angle)
    const sa = Math.sin(angle)

    const add = (
      id: string,
      outer: Ring,
      holes: readonly Ring[],
      lo: number,
      hi: number,
      category: number,
      flags = 0,
    ) => {
      if (!(hi > lo)) return
      const solid = category === BOX_CATEGORY_STRUCTURAL
      const minArea = solid ? 0 : 0.004 / Math.max(0.05, hi - lo)
      const res = extractLocalStrips(outer, holes, 0.025, minArea)
      if (!res) return
      rawStripCount += res.rawCount
      const { cos: c, sin: s, strips } = res
      const cos = c * ca - s * sa
      const sin = s * ca + c * sa
      const cy = ty + (lo + hi) * 0.5
      const ey = (hi - lo) * 0.5
      for (const st of strips) {
        const x = (st.u0 + st.u1) * 0.5
        const mid = (st.v0 + st.v1) * 0.5
        const lx = x * c - mid * s
        const lz = x * s + mid * c
        floats.push(
          tx + lx * ca - lz * sa,
          cy,
          tz + lx * sa + lz * ca,
          cos,
          (st.u1 - st.u0) * 0.5,
          ey,
          (st.v1 - st.v0) * 0.5,
          sin,
          category,
          flags,
        )
        nodeIds.push(id)
      }
    }

    for (const p of prisms) {
      if (!['wall', 'item', 'column', 'cabinet', 'shelf', 'stair', 'other'].includes(p.kind)) {
        continue
      }
      if (plants.has(p.nodeId)) continue
      const category =
        p.kind === 'wall' || p.kind === 'column'
          ? BOX_CATEGORY_STRUCTURAL
          : p.kind === 'stair'
            ? BOX_CATEGORY_STAIR
            : BOX_CATEGORY_PROP
      add(p.nodeId, p.outer, p.holes, p.z0, p.z1, category)
    }
    for (const f of floors) {
      const plate = floorPlates.get(f.nodeId)
      if (!plate) continue
      const thickness = plate.high - plate.low
      add(f.nodeId, f.outer, f.holes, f.y - thickness, f.y, BOX_CATEGORY_STRUCTURAL)
    }
    const base = elevations.get(levelId)?.baseY ?? 0
    for (const { id, outer, holes, low, high, pool } of plates.get(levelId) ?? [])
      add(
        id,
        outer,
        holes,
        base + low,
        base + high,
        BOX_CATEGORY_STRUCTURAL,
        pool ? BOX_FLAG_POOL : 0,
      )
  }

  return {
    data: new Float32Array(floats),
    nodeIds,
    rawStripCount,
    boxCount: nodeIds.length,
  }
}
