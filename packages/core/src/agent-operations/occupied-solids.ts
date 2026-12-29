import {
  type AnyNode,
  type GeometryArtifactManifest,
  getScaledDimensions,
  type ItemNode,
} from '../schema'
import { type BlockedDoorIssue, findBlockedDoors } from '../services/door-clearance'
import type { ItemSolid, ToLevel } from '../services/item-solids'

type Point = [number, number]

/** How far the parts' boxes may fall short of the build's bounds and still be all of it (m). */
const PARTS_COVER_M = 0.01

const plan = (toLevel: ToLevel, ring: readonly Point[]): Point[] =>
  ring.map(([x, z]) => {
    const [px, , pz] = toLevel([x, 0, z])
    return [px, pz]
  })

/** Whether the named parts account for the build: their boxes reach its bounds and every flat face read belongs to one. */
function partsCoverBuild(
  manifest: Pick<GeometryArtifactManifest, 'bounds' | 'surfaces' | 'undersides'>,
  boxes: readonly GeometryArtifactManifest['bounds'][],
): boolean {
  if ([...manifest.surfaces, ...manifest.undersides].some((face) => !face.part)) return false
  return [0, 1, 2].every(
    (axis) =>
      Math.min(...boxes.map((box) => box.min[axis]!)) <=
        manifest.bounds.min[axis]! + PARTS_COVER_M &&
      Math.max(...boxes.map((box) => box.max[axis]!)) >= manifest.bounds.max[axis]! - PARTS_COVER_M,
  )
}

/**
 * What a scripted build occupies, in its level's frame, to say a place is clear of it: the outline
 * the compiler traced from its meshes (`shape`, never less than the build), else the boxes of its
 * parts when there are several and they account for what the manifest records of it. A mesh in no
 * part, with no flat face and inside the parts' extent, is recorded nowhere and is missed. Null when
 * the manifest has neither: only the one box round the build is known.
 */
export function occupiedSolids(
  manifest: Pick<
    GeometryArtifactManifest,
    'bounds' | 'surfaces' | 'undersides' | 'parts' | 'shape'
  >,
  toLevel: ToLevel,
): ItemSolid[] | null {
  const lift = (y: number) => toLevel([0, y, 0])[1]
  if (manifest.shape?.bands.length)
    return manifest.shape.bands.map(({ y0, y1, polygons }) => ({
      polygons: polygons.map(({ outer, holes = [] }) => ({
        outer: plan(toLevel, outer),
        holes: holes.map((hole) => plan(toLevel, hole)),
      })),
      y0: lift(y0),
      y1: lift(y1),
    }))
  const boxes = manifest.parts.flatMap((part) => (part.bounds ? [part.bounds] : []))
  if (boxes.length < 2 || boxes.length < manifest.parts.length || !partsCoverBuild(manifest, boxes))
    return null
  return boxes.map(({ min, max }) => ({
    polygons: [
      {
        outer: plan(toLevel, [
          [min[0], min[2]],
          [max[0], min[2]],
          [max[0], max[2]],
          [min[0], max[2]],
        ]),
        holes: [],
      },
    ],
    y0: lift(min[1]),
    y1: lift(max[1]),
  }))
}

/**
 * The doors items block by their boxes, less those a script's box alone reaches: of an item whose
 * solids are known, one of them must stand at the door. What stays reads as it did by the box.
 */
export function blockedByOccupied(
  args: Parameters<typeof findBlockedDoors>[0],
  occupiedBy: (node: ItemNode) => ItemSolid[] | null,
): BlockedDoorIssue[] {
  const nodes = [...args.nodes]
  const blocked = findBlockedDoors({ ...args, nodes })
  const ids = new Set(blocked.map((issue) => issue.itemId))
  const occupied = new Map<string, ItemSolid[]>()
  for (const node of nodes) {
    const solids = node.type === 'item' && ids.has(node.id) ? occupiedBy(node) : null
    if (solids) occupied.set(node.id, solids)
  }
  if (!occupied.size) return blocked
  const key = (issue: BlockedDoorIssue) => `${issue.doorId}/${issue.itemId}`
  const standing = new Set(
    findBlockedDoors({
      ...args,
      nodes,
      solidsOf: (node) => occupied.get(node.id) ?? args.solidsOf?.(node) ?? null,
    }).map(key),
  )
  return blocked.filter((issue) => standing.has(key(issue)))
}

/** An upright item's bottom and top in its host's frame, or null when it leans or its size is unknown. */
function heightsInHost(item: ItemNode): [number, number] | null {
  if (Math.abs(item.rotation[0]) > 1e-6 || Math.abs(item.rotation[2]) > 1e-6) return null
  const base = item.position[1]
  const bounds = item.source?.manifest?.bounds
  const scale = item.scale[1] * (item.asset.scale?.[1] ?? 1)
  const span: [number, number] = bounds
    ? [base + bounds.min[1] * scale, base + bounds.max[1] * scale]
    : [base, base + getScaledDimensions(item)[1]]
  return span.every(Number.isFinite) && span[0] < span[1] ? span : null
}

/** Whether two items one shelf holds are at different heights, one wholly above the other: on two boards. */
export function apartOnShelf(
  a: AnyNode | undefined,
  b: AnyNode | undefined,
  nodes: Record<string, AnyNode>,
): boolean {
  if (a?.type !== 'item' || b?.type !== 'item' || !a.parentId || a.parentId !== b.parentId)
    return false
  if (nodes[a.parentId]?.type !== 'shelf') return false
  const [first, second] = [heightsInHost(a), heightsInHost(b)]
  if (!first || !second) return false
  return first[0] >= second[1] - 1e-3 || second[0] >= first[1] - 1e-3
}
