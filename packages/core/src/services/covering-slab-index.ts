import type { SlabNode, WallNode } from '../schema'

type Bounds = { minX: number; minZ: number; maxX: number; maxZ: number }
type Entry = Bounds & { slab: SlabNode; order: number }
type Branch = Bounds & { left?: Branch; right?: Branch; entries?: Entry[] }

function overlaps(a: Bounds, b: Bounds): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ
}

function build(entries: Entry[]): Branch {
  const bounds = entries.reduce<Bounds>(
    (box, entry) => ({
      minX: Math.min(box.minX, entry.minX),
      minZ: Math.min(box.minZ, entry.minZ),
      maxX: Math.max(box.maxX, entry.maxX),
      maxZ: Math.max(box.maxZ, entry.maxZ),
    }),
    { minX: Infinity, minZ: Infinity, maxX: -Infinity, maxZ: -Infinity },
  )
  if (entries.length <= 8) return { ...bounds, entries }
  const x = bounds.maxX - bounds.minX >= bounds.maxZ - bounds.minZ
  entries.sort((a, b) =>
    x ? a.minX + a.maxX - (b.minX + b.maxX) : a.minZ + a.maxZ - (b.minZ + b.maxZ),
  )
  const middle = Math.floor(entries.length / 2)
  return { ...bounds, left: build(entries.slice(0, middle)), right: build(entries.slice(middle)) }
}

/** Broad phase for the covering slabs shared by every wall on a storey. */
export class CoveringSlabIndex {
  private readonly root: Branch

  constructor(slabs: readonly SlabNode[]) {
    this.root = build(
      slabs.map((slab, order) => {
        const box: Entry = {
          slab,
          order,
          minX: Infinity,
          minZ: Infinity,
          maxX: -Infinity,
          maxZ: -Infinity,
        }
        for (const [x, z] of slab.polygon) {
          box.minX = Math.min(box.minX, x)
          box.minZ = Math.min(box.minZ, z)
          box.maxX = Math.max(box.maxX, x)
          box.maxZ = Math.max(box.maxZ, z)
        }
        return box
      }),
    )
  }

  query(
    wall: Pick<WallNode, 'start' | 'end'> & Partial<Pick<WallNode, 'curveOffset' | 'thickness'>>,
  ): SlabNode[] {
    // Enclose the whole thickness band and arc, including endpoint boundary contact.
    const padding = Math.abs(wall.curveOffset ?? 0) + (wall.thickness ?? 0.2) + 0.001
    const bounds = {
      minX: Math.min(wall.start[0], wall.end[0]) - padding,
      maxX: Math.max(wall.start[0], wall.end[0]) + padding,
      minZ: Math.min(wall.start[1], wall.end[1]) - padding,
      maxZ: Math.max(wall.start[1], wall.end[1]) + padding,
    }
    const found: Entry[] = []
    const visit = (branch: Branch) => {
      if (!overlaps(bounds, branch)) return
      if (branch.entries) {
        for (const entry of branch.entries) if (overlaps(bounds, entry)) found.push(entry)
      } else {
        visit(branch.left!)
        visit(branch.right!)
      }
    }
    visit(this.root)
    return found.sort((a, b) => a.order - b.order).map((entry) => entry.slab)
  }
}
