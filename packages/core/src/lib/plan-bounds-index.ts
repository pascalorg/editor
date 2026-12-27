import type { PlanAabb } from './plan-footprint'

export function polygonBounds(points: readonly (readonly number[])[]): PlanAabb {
  let minX = Infinity,
    maxX = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity
  for (const [x, z] of points) {
    minX = Math.min(minX, x!)
    minZ = Math.min(minZ, z!)
    maxX = Math.max(maxX, x!)
    maxZ = Math.max(maxZ, z!)
  }
  return { minX, maxX, minZ, maxZ }
}

// Keep large extents outside the grid. Even a malformed coordinate must never
// allocate a city-sized rectangle or prevent the cell counter from advancing.
function cells(box: PlanAabb) {
  const x0 = Math.floor(box.minX / 4),
    x1 = Math.floor(box.maxX / 4)
  const z0 = Math.floor(box.minZ / 4),
    z1 = Math.floor(box.maxZ / 4)
  if (
    ![x0, x1, z0, z1].every(Number.isSafeInteger) ||
    x0 > x1 ||
    z0 > z1 ||
    (x1 - x0 + 1) * (z1 - z0 + 1) > 256
  )
    return
  const result: string[] = []
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) result.push(`${x},${z}`)
  return result
}

/** Level-local broad phase. Retain insertion order for deterministic support ties. */
export class PlanBoundsIndex<T> {
  private readonly entries = new Map<string, { box: PlanAabb; value: T; order: number }>()
  private readonly grid = new Map<string, Set<string>>()
  private readonly overflow = new Set<string>()
  private sequence = 0

  delete(id: string) {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    this.overflow.delete(id)
    for (const key of cells(entry.box) ?? []) {
      const bucket = this.grid.get(key)!
      bucket.delete(id)
      if (!bucket.size) this.grid.delete(key)
    }
  }
  set(id: string, value: T, box: PlanAabb) {
    const order = this.entries.get(id)?.order ?? this.sequence++
    this.delete(id)
    this.entries.set(id, { value, box, order })
    const keys = cells(box)
    if (!keys) this.overflow.add(id)
    else
      for (const key of keys) {
        let bucket = this.grid.get(key)
        if (!bucket) {
          bucket = new Set()
          this.grid.set(key, bucket)
        }
        bucket.add(id)
      }
  }
  query(box: PlanAabb): T[] {
    const keys = cells(box)
    const ids = new Set(keys ? this.overflow : this.entries.keys())
    for (const key of keys ?? []) for (const id of this.grid.get(key) ?? []) ids.add(id)
    return [...ids]
      .map((id) => this.entries.get(id)!)
      .filter(
        ({ box: b }) =>
          !(b.maxX < box.minX || b.minX > box.maxX || b.maxZ < box.minZ || b.minZ > box.maxZ),
      )
      .sort((a, b) => a.order - b.order)
      .map((entry) => entry.value)
  }
}
