import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, RockNode, SlabNode } from '../schema'
import { getLevelElevations } from '../services/storey'
import { liftedManualSlab } from './floor-construction-lift'
import { intersection, type Ring } from './polygon-boolean'
import { rockSections } from './rock-form-builder'
import { rockSpan } from './rock-ground'
import { FLAT_GROUND_Y } from './site-ground-height'
import { persistedTerrainFieldOf } from './terrain-source-persisted'

type Nodes = Readonly<Record<string, AnyNode>>

/** A slab's place in its Site: the level and building above it, and the Site itself. */
type SiteChain = NonNullable<ReturnType<typeof siteChain>>

function siteChain(slab: SlabNode, nodes: Nodes) {
  return rockSiteChain(nodes[slab.parentId ?? ''], (id) => nodes[id])
}
export function rockSiteChain(
  level: AnyNode | undefined,
  resolve: (id: string) => AnyNode | undefined,
) {
  const building = level?.parentId ? resolve(level.parentId) : undefined
  const site = building?.parentId ? resolve(building.parentId) : undefined
  if (level?.type !== 'level' || building?.type !== 'building' || site?.type !== 'site') return null
  if (Math.abs(building.rotation[0]) > 1e-9 || Math.abs(building.rotation[2]) > 1e-9) return null
  return { level, building, site }
}

/** Cut callers supply authored slabs; resolve their construction lift without changing them. */
function slabTopY(slab: SlabNode, nodes: Nodes, chain: SiteChain) {
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  return (
    chain.building.position[1] +
    (elevations.get(chain.level.id)?.baseY ?? 0) +
    liftedManualSlab(nodes, slab).elevation
  )
}

/** Site-frame plan points to the slab's level frame: the inverse of the building's placement. */
function toLevelFrame(
  building: { position: number[]; rotation: number[] },
  [x, z]: [number, number],
) {
  const angle = building.rotation[1] ?? 0
  const [dx, dz] = [x - (building.position[0] ?? 0), z - (building.position[2] ?? 0)]
  return [
    Math.cos(angle) * dx - Math.sin(angle) * dz,
    Math.sin(angle) * dx + Math.cos(angle) * dz,
  ] as [number, number]
}

export function rocksOf(siteId: string, nodes: Nodes): RockNode[] {
  return queryNodes<RockNode>(nodes, { type: 'rock', parentId: siteId }).filter(
    (node) => node.visible !== false,
  )
}

const ROCK_REACH_PAD = 2e-3
const ROCK_REACH_RELATIVE_PAD = 1e-6

/** A slab outline's plan bounds in its level frame, with that frame's turn. */
type SlabReach = {
  cos: number
  sin: number
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

function slabReachOf(slab: SlabNode, chain: SiteChain): SlabReach {
  const angle = chain.building.rotation[1] ?? 0
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const [x, z] of slab.polygon) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { cos: Math.cos(angle), sin: Math.sin(angle), minX, maxX, minZ, maxZ }
}

/**
 * True only when no section of the rock can reach the slab's outline, at any height.
 *
 * Every vertex the rock form emits is a convex combination of its footprint's corners: ring 0 is
 * the footprint and every other ring is pulled towards an interior centre by a radius clamped to
 * at most 1, whatever the type, strata or weathering. A section is cut from those vertices, so it
 * lies in the footprint's bounds; the level frame is a rigid turn and shift, so it lies in the
 * bounds of the four turned corners. The pad covers the mesh's Float32 storage (6e-8 relative) and
 * the 1e-4 m the polygon clipper itself allows between bounds, so a pruned pair is one `intersection`
 * would have answered with nothing. Non-finite bounds compare false and are never pruned.
 */
function rockClearOfSlab(rock: RockNode, chain: SiteChain, reach: SlabReach): boolean {
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const [x, z] of rock.polygon) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  const px = chain.building.position[0] ?? 0
  const pz = chain.building.position[2] ?? 0
  let lowX = Infinity
  let highX = -Infinity
  let lowZ = Infinity
  let highZ = -Infinity
  let size = 0
  for (const x of [minX, maxX])
    for (const z of [minZ, maxZ]) {
      const dx = x - px
      const dz = z - pz
      const localX = reach.cos * dx - reach.sin * dz
      const localZ = reach.sin * dx + reach.cos * dz
      if (localX < lowX) lowX = localX
      if (localX > highX) highX = localX
      if (localZ < lowZ) lowZ = localZ
      if (localZ > highZ) highZ = localZ
      size = Math.max(size, Math.abs(x), Math.abs(z), Math.abs(localX), Math.abs(localZ))
    }
  const pad = ROCK_REACH_PAD + ROCK_REACH_RELATIVE_PAD * size
  return (
    highX + pad < reach.minX ||
    reach.maxX + pad < lowX ||
    highZ + pad < reach.minZ ||
    reach.maxZ + pad < lowZ
  )
}

/** The holes rocks of the slab's Site leave in it, one rock's after another's. */
function holesOf(rocks: readonly RockNode[], slab: SlabNode, nodes: Nodes, chain: SiteChain) {
  const reach = slabReachOf(slab, chain)
  const reaching = rocks.filter((rock) => !rockClearOfSlab(rock, chain, reach))
  // Most rocks of a Site stand clear of any one slab: neither their mesh nor the slab's height is
  // worked out for them.
  if (!reaching.length) return []
  const top = slabTopY(slab, nodes, chain)
  // Only terrain supports the rock: climbing this slab would erase the intended cut.
  const terrain = persistedTerrainFieldOf(chain.site, nodes)
  return reaching.flatMap((rock): Ring[] => {
    const { footY, topY } = rockSpan(rock, terrain, FLAT_GROUND_Y)
    if (top < footY || top > topY) return []
    const sections = rockSections(rock, (top - footY) / (topY - footY), { footY, topY })
    return sections.flatMap((section) =>
      intersection(
        section.map((point) => toLevelFrame(chain.building, point)),
        slab.polygon,
      ).map((polygon) => polygon.outer),
    )
  })
}

/** The holes a rock leaves in the slabs of its Site, with the slab each is in. */
export function rockHolesIn(slab: SlabNode, rock: RockNode, nodes: Nodes): Ring[] {
  const chain = siteChain(slab, nodes)
  return chain && rock.parentId === chain.site.id ? holesOf([rock], slab, nodes, chain) : []
}

/**
 * The holes the rocks that rise through a slab leave in it: each rock's cross-section at the
 * slab's top, in the slab's frame, kept to the slab's own outline. A rock that ends below the top
 * or starts above it leaves none. Derived, so moving or deleting a rock cannot leave a stale one.
 */
export function rockSlabHoles(slab: SlabNode, nodes: Nodes): Ring[] {
  const chain = siteChain(slab, nodes)
  return chain ? holesOf(rocksOf(chain.site.id, nodes), slab, nodes, chain) : []
}
