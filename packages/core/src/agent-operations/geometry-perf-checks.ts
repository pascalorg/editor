import { levelBuildingId } from '../building/level-duplication'
import { artifactUrl } from '../lib/artifact-store'
import { isScriptedNode, type ScriptedNode } from '../lib/geometry-script-node'
import { resolveLinkedLevelPrototype } from '../lib/level-instance'
import { itemLights } from '../lib/light-sources'
import { isOpenAirRoom } from '../lib/outdoor-room'
import { nodeRegistry } from '../registry'
import type { NodePerfCost } from '../registry/types'
import type {
  AnyNode,
  AnyNodeId,
  GeometryArtifactManifest,
  ItemNode,
  LevelNode,
  ProceduralItemNode,
  SlabNode,
  VisualTier,
  WallNode,
  ZoneNode,
} from '../schema'
import { isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import { sceneLightCost, storeyPlacements, underLinkedLevel, visible } from './scene-light-cost'
import { levelIdOf, queryNodes } from './scene-queries'
import type { SceneNodes } from './types'
import { registerSceneCheck, registerSceneReport } from './verify-scene'

export const GEOMETRY_PERF_CHECK_CODES = [
  'script_excessive_meshes',
  'script_excessive_emissives',
  'script_excessive_transparents',
  'script_duplicate_unshared',
  'script_repeated_heavy_asset',
  'item_missing_visual_lod',
  'scene_geometry_budget_heavy',
  'scene_excessive_water_reflectors',
  'scene_excessive_shadow_lights',
  'procedural_geometry_budget_heavy',
  'level_duplicate_unlinked',
  'building_no_enclosed_rooms',
] as const

export type PerfTier = 'green' | 'amber' | 'red'
type Band = { readonly amber: number; readonly red: number }

/**
 * Green / amber / red bands for geometry cost: a value strictly above `amber` is amber, strictly
 * above `red` is red. A finding at amber is `info`; at red it is a `warning`, which the Pro
 * completion gate states once (one findings nudge) and never holds the turn on, so a deliberate
 * monumental build still finishes. `object` bands read one compiled artifact (add_object's `cost`);
 * `scene` bands read the visible scene. Bands marked report-only are uncalibrated and never raise
 * a finding: geometryBudget shows where the scene sits in them.
 */
export const PERF_BUDGET = {
  object: {
    /** Post-merge meshes, the draw groups of LOD0. Above red: `script_excessive_meshes`. */
    drawGroups: { amber: 24, red: 32 },
    /** Above red: `script_excessive_emissives`. */
    emissiveMeshes: { amber: 8, red: 12 },
    /** Above amber: `script_excessive_transparents` (info); above red, a warning. */
    transparentMeshes: { amber: 16, red: 48 },
    /** Report-only. */
    drawnTriangles: { amber: 50_000, red: 150_000 },
    /** A high-detail base needs at least one usable cheaper mesh. */
    singleTierTriangles: { amber: 2_500, red: 150_000 },
    /** Report-only. */
    materials: { amber: 8, red: 16 },
    /** Report-only. */
    lights: { amber: 2, red: 8 },
    /** Report-only. */
    instancedCopies: { amber: 10_000, red: 50_000 },
  },
  scene: {
    /** `scene_geometry_budget_heavy` above amber; a warning above red. */
    scriptedTriangles: { amber: 300_000, red: 1_000_000 },
    reportedMeshes: { amber: 300, red: 1_000 },
    animatedItems: { amber: 12, red: 32 },
    /** `script_repeated_heavy_asset` from 50 000 triangles; a warning above red. */
    repeatedAssetTriangles: { amber: 49_999, red: 500_000 },
    /** `procedural_geometry_budget_heavy` from 1 000 primitives; a warning above red. */
    proceduralShapes: { amber: 999, red: 4_000 },
    /** Above red: `scene_excessive_water_reflectors`. */
    waterSurfaces: { amber: 1, red: 2 },
    /** Above red: `scene_excessive_shadow_lights`. */
    shadowLights: { amber: 4, red: 8 },
    /** `level_duplicate_unlinked` from three matching storeys; a warning above red. */
    duplicateLevels: { amber: 2, red: 7 },
    /** Report-only. */
    lights: { amber: 32, red: 64 },
    /** Report-only: `perfCost` draw estimates are uncalibrated. */
    drawsEstimate: { amber: 1_500, red: 3_000 },
  },
} as const satisfies Record<'object' | 'scene', Record<string, Band>>

export const perfTier = (value: number, band: Band): PerfTier =>
  value > band.red ? 'red' : value > band.amber ? 'amber' : 'green'

const severityOf = (tier: PerfTier) => (tier === 'red' ? 'warning' : 'info')

export type GeometryPerfIssue = {
  type: (typeof GEOMETRY_PERF_CHECK_CODES)[number]
  severity: 'warning' | 'info'
  /** The PERF_BUDGET band the finding sits in: `red` findings are warnings, `amber` ones info. */
  tier: Exclude<PerfTier, 'green'>
  nodeIds: string[]
  message: string
}

type AssetCost = {
  nodeId: string
  name: string
  instances: number
  triangles: number
  meshes: number
}

const quantizeCm = (v: number) => Math.round(v * 100)

function wallSignatureToken(wall: WallNode): string {
  const x0 = quantizeCm(wall.start[0])
  const z0 = quantizeCm(wall.start[1])
  const x1 = quantizeCm(wall.end[0])
  const z1 = quantizeCm(wall.end[1])
  const ordered =
    x0 < x1 || (x0 === x1 && z0 <= z1) ? `${x0},${z0}:${x1},${z1}` : `${x1},${z1}:${x0},${z0}`
  return `w:${ordered}`
}

function slabSignatureToken(slab: SlabNode): string | null {
  if (!Array.isArray(slab.polygon) || slab.polygon.length < 3) return null
  const pts = slab.polygon.map(([x, z]) => `${quantizeCm(x)},${quantizeCm(z)}`).sort()
  return `s:${pts.join(';')}`
}

function polygonToken(prefix: string, polygon: unknown): string | null {
  if (!Array.isArray(polygon) || polygon.length < 3) return null
  const pts = (polygon as [number, number][])
    .map(([x, z]) => `${quantizeCm(x)},${quantizeCm(z)}`)
    .sort()
  return `${prefix}:${pts.join(';')}`
}

/** Shared tokens over the larger set, after the tokens every storey of the building holds. */
function signatureOverlap(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
  shell: ReadonlySet<string>,
): number {
  let sizeA = 0
  let sizeB = 0
  let shared = 0
  for (const token of a) {
    if (shell.has(token)) continue
    sizeA += 1
    if (b.has(token)) shared += 1
  }
  for (const token of b) if (!shell.has(token)) sizeB += 1
  const denom = Math.max(sizeA, sizeB)
  // Nothing beyond the shared shell on either storey: the two are the same storey.
  if (denom === 0) return 1
  return shared / denom
}

/**
 * Storeys whose walls, floor plates, rooms, openings and items match: copies that could be linked
 * levels. A storey's signature holds its structure (walls, manual slabs) and its content (zones,
 * door / window placements, items), so storeys that share one exterior envelope (a tower's shell
 * over a lobby, offices and a sky lobby) differ by what stands inside it. Tokens present on every
 * storey of a building (the shared shell) are left out of the comparison.
 */
function duplicateUnlinkedLevelIssues(nodes: SceneNodes): GeometryPerfIssue[] {
  const levels = queryNodes<LevelNode>(nodes, { type: 'level' })
    .filter((level) => !level.instanceOf && visible(nodes, level))
    .sort((a, b) => a.level - b.level || a.id.localeCompare(b.id))
  if (levels.length < 3) return []

  const signatures = new Map<string, Set<string>>()
  const content = new Map<string, Set<string>>()
  const add = (into: Map<string, Set<string>>, levelId: string, token: string) => {
    let set = into.get(levelId)
    if (!set) {
      set = new Set()
      into.set(levelId, set)
    }
    set.add(token)
  }

  const derivedSlabTokens = new Map<string, Set<string>>()
  for (const wall of queryNodes(nodes, { type: 'wall' })) {
    if (!isNativeWall(wall) || !wall.parentId || !visible(nodes, wall)) continue
    add(signatures, wall.parentId, wallSignatureToken(wall))
  }
  for (const slab of queryNodes(nodes, { type: 'slab' })) {
    if (!isNativeSlab(slab) || !slab.parentId || !visible(nodes, slab)) continue
    const token = slabSignatureToken(slab)
    if (!token) continue
    if (slab.boundary === 'auto') add(derivedSlabTokens, slab.parentId, token)
    else add(signatures, slab.parentId, token)
  }
  // Fall back to derived slabs only for levels with no authored walls/manual slabs.
  for (const [levelId, set] of derivedSlabTokens) {
    if (!signatures.has(levelId)) signatures.set(levelId, set)
  }
  for (const zone of queryNodes<ZoneNode>(nodes, { type: 'zone' })) {
    if (!visible(nodes, zone)) continue
    const levelId = levelIdOf(nodes, zone.id)
    const token = polygonToken('z', zone.polygon)
    if (levelId && token) add(content, levelId, token)
  }
  const placed = (node: AnyNode, token: (wall: string | undefined, at: string) => string) => {
    if (!visible(nodes, node)) return
    const levelId = levelIdOf(nodes, node.id)
    if (!levelId) return
    const host = node.parentId ? nodes[node.parentId] : undefined
    const [x = 0, , z = 0] = (node as { position?: number[] }).position ?? []
    const at = `${quantizeCm(x)},${quantizeCm(z)}`
    add(content, levelId, token(isNativeWall(host) ? wallSignatureToken(host) : undefined, at))
  }
  for (const item of queryNodes<ItemNode>(nodes, { type: 'item' }))
    placed(
      item,
      (wall = '', at) => `i:${item.source?.artifact ?? item.asset?.id ?? 'item'}:${wall}:${at}`,
    )
  for (const opening of queryNodes(nodes, { type: ['door', 'window'] }))
    placed(opening, (wall = 'free', at) => `o:${opening.type}:${wall}:${at}`)
  for (const [levelId, set] of content) {
    const sig = signatures.get(levelId)
    if (!sig) continue
    for (const token of set) sig.add(token)
  }

  const byBuilding = new Map<string, LevelNode[]>()
  for (const level of levels) {
    if (!signatures.has(level.id)) continue
    const key = level.parentId ?? '__root__'
    const group = byBuilding.get(key) ?? []
    group.push(level)
    byBuilding.set(key, group)
  }

  const issues: GeometryPerfIssue[] = []
  for (const group of byBuilding.values()) {
    if (group.length < 3) continue
    // The building's shared shell: tokens every storey with a signature holds.
    const shell = new Set(signatures.get(group[0]!.id)!)
    for (const level of group.slice(1)) {
      const sig = signatures.get(level.id)!
      for (const token of shell) if (!sig.has(token)) shell.delete(token)
    }
    const clustered = new Set<string>()
    for (let i = 0; i < group.length; i += 1) {
      const seed = group[i]!
      if (clustered.has(seed.id)) continue
      const seedSig = signatures.get(seed.id)!
      const cluster: LevelNode[] = [seed]
      for (let j = i + 1; j < group.length; j += 1) {
        const candidate = group[j]!
        if (clustered.has(candidate.id)) continue
        const candidateSig = signatures.get(candidate.id)!
        if (signatureOverlap(seedSig, candidateSig, shell) > 0.95) {
          cluster.push(candidate)
        }
      }
      const tier = perfTier(cluster.length, PERF_BUDGET.scene.duplicateLevels)
      if (tier !== 'green') {
        for (const member of cluster) clustered.add(member.id)
        const preview = cluster
          .slice(0, 5)
          .map((l) => l.name || l.id)
          .join(', ')
        issues.push({
          type: 'level_duplicate_unlinked',
          severity: severityOf(tier),
          tier,
          nodeIds: cluster.map((l) => l.id),
          message: `${cluster.length} non-linked levels (${preview}${cluster.length > 5 ? ', ...' : ''}) share near-identical wall/slab layouts, rooms, openings and items (>95% overlap). Each holds and draws its own geometry.`,
        })
      }
    }
  }
  return issues
}

// The graph can prove an authored enclosure, but only the viewer can test overhead cover.
function missingRoomIssues(nodes: SceneNodes): GeometryPerfIssue[] {
  const levels = queryNodes<LevelNode>(nodes, { type: 'level' })
  if (levels.length < 2) return []
  const walls = new Map<string, number>()
  const zones: Record<string, ZoneNode> = {}
  const enclosed = new Set<string>()
  for (const wall of queryNodes(nodes, { type: 'wall' }))
    if (wall.parentId && visible(nodes, wall))
      walls.set(wall.parentId, (walls.get(wall.parentId) ?? 0) + 1)
  for (const zone of queryNodes<ZoneNode>(nodes, { type: 'zone' }))
    if (zone.parentId && visible(nodes, zone)) zones[zone.id] = zone
  for (const zone of Object.values(zones)) {
    if (zone.parentId && zone.enclosureStatus === 'enclosed' && !isOpenAirRoom(zones, zone))
      enclosed.add(zone.parentId)
  }
  const buildings = new Map<string, { levels: number; walls: number; enclosed: boolean }>()
  for (const level of levels) {
    const building = levelBuildingId(nodes as Record<AnyNodeId, AnyNode>, level)
    if (!building || !visible(nodes, level)) continue
    const id = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level)?.prototype.id : level.id
    if (!id) continue
    const count = buildings.get(building) ?? { levels: 0, walls: 0, enclosed: false }
    count.levels++
    count.walls += walls.get(id) ?? 0
    count.enclosed ||= enclosed.has(id)
    buildings.set(building, count)
  }
  const issues: GeometryPerfIssue[] = []
  for (const [id, count] of buildings) {
    if (count.levels < 2 || count.walls < 8 || count.enclosed) continue
    issues.push({
      type: 'building_no_enclosed_rooms',
      severity: 'warning',
      tier: 'red',
      nodeIds: [id],
      message: `Building has ${count.levels} levels and ${count.walls} walls but no indoor zones marked enclosed. Check indoor room boundaries and overhead cover for local lighting. Keep outdoor terraces open.`,
    })
  }
  return issues
}

const isWaterSlot = (slot: string) => slot === 'water' || slot === 'slot_water'

/** Where node costs come from: the kinds that declare one, and each node's `perfCost`. */
export type PerfCostResolver = {
  kinds: readonly string[]
  cost: (node: AnyNode, nodes: SceneNodes) => NodePerfCost | undefined
}

const registryPerfCost = (): PerfCostResolver => ({
  kinds: [...nodeRegistry.kindEntries()]
    .filter(([, definition]) => definition.perfCost)
    .map(([kind]) => kind),
  cost: (node, nodes) => nodeRegistry.forNode(node)?.perfCost?.(node as never, { nodes }),
})

/** Instanced copies a compile reported (`stats.instancedCopies`); absent on older artifacts. */
export const manifestInstancedCopies = (manifest: GeometryArtifactManifest): number | undefined => {
  const copies = (manifest.stats as { instancedCopies?: unknown } | undefined)?.instancedCopies
  return typeof copies === 'number' && Number.isFinite(copies) ? copies : undefined
}

const tierLabel = (tier?: VisualTier) =>
  !tier
    ? 'missing'
    : tier.kind === 'mesh'
      ? `mesh (${tier.cost.drawnTriangles} triangles, ${tier.cost.drawGroups} draw groups)`
      : tier.kind === 'reuse'
        ? `reuses LOD${tier.level}`
        : 'culled'

function baseTriangles(node: ItemNode | ScriptedNode) {
  const manifest = node.source?.manifest
  if (manifest) return manifest.lods?.lod0.drawnTriangles ?? manifest.triangles
  return node.type === 'item' ? (node.asset?.visualLods?.base.triangles ?? 0) : 0
}

/** Reuse and culling can save work, but neither supplies a lower-detail mesh. */
function visualLodGap(node: ItemNode | ScriptedNode) {
  const manifest = node.source?.manifest
  const triangles = baseTriangles(node)
  if (
    node.type === 'item' &&
    (node.asset?.interactive ||
      manifest?.animations?.length ||
      manifest?.lights?.length ||
      manifest?.cutout ||
      manifest?.collider)
  )
    return 'The viewer requires LOD0 for interaction, animation, lights, cutouts or collision. Reduce the base or separate static geometry.'
  if (manifest) {
    const lods = manifest.lods
    if (
      [lods?.lod1, lods?.lod2].some(
        (tier) =>
          tier?.kind === 'mesh' &&
          tier.artifact !== node.source?.artifact &&
          tier.cost.drawnTriangles > 0 &&
          tier.cost.drawnTriangles < triangles &&
          tier.cost.drawGroups > 0,
      )
    )
      return
    return `LOD1 ${tierLabel(lods?.lod1)}, LOD2 ${tierLabel(lods?.lod2)}. Generate or author a distinct mid or far mesh with fewer drawn triangles than LOD0.`
  }
  if (node.type !== 'item') return
  const tiers = node.asset?.visualLods
  if (!tiers) return
  const { base } = tiers
  if (base.url !== node.asset.src)
    return 'Catalog LODs reference a different base URL. Regenerate them for the current model.'
  if (
    [tiers.mid, tiers.cullFar ? undefined : tiers.far].some(
      (tier) =>
        tier &&
        tier.triangles > 0 &&
        tier.triangles < triangles &&
        tier.hash !== base.hash &&
        (tier.url || tier.hash) &&
        tier.url !== base.url &&
        tier.url !== artifactUrl(base.hash),
    )
  )
    return
  return 'Publish a distinct catalog mid or far mesh with fewer triangles and attach it to asset.visualLods.'
}

/**
 * One compiled artifact's cost, read off its stored manifest: what add_object reports beside the
 * object it placed. Facts only; `note` names the PERF_BUDGET.object bands a figure is above.
 */
export function objectCost(manifest: GeometryArtifactManifest) {
  const { stats, lods, slots, parts, lights } = manifest
  const lod0 = lods?.lod0
  const instancedCopies = manifestInstancedCopies(manifest)
  const cost = {
    drawGroups: lod0?.drawGroups ?? stats?.meshes ?? null,
    ...(instancedCopies === undefined ? {} : { instancedCopies }),
    storedTriangles: lod0?.storedTriangles ?? null,
    drawnTriangles: lod0?.drawnTriangles ?? manifest.triangles,
    materials: stats?.distinctMaterials ?? slots.length,
    emissive: stats?.emissiveMeshes ?? null,
    transparent: stats?.transparentMeshes ?? null,
    slotsVsParts: { slots: slots.length, parts: parts.length },
    lod1: lods ? tierLabel(lods.lod1) : 'none',
    lod2: lods ? tierLabel(lods.lod2) : 'none',
    lights: lights.length,
  }
  const { object } = PERF_BUDGET
  const above: string[] = []
  const check = (label: string, value: number | null | undefined, band: Band) => {
    const tier = typeof value === 'number' ? perfTier(value, band) : 'green'
    if (tier !== 'green') above.push(`${label} ${value} is above the ${tier} band (${band[tier]})`)
  }
  check('drawGroups', cost.drawGroups, object.drawGroups)
  check('drawnTriangles', cost.drawnTriangles, object.drawnTriangles)
  check('materials', cost.materials, object.materials)
  check('emissive', cost.emissive, object.emissiveMeshes)
  check('transparent', cost.transparent, object.transparentMeshes)
  check('lights', cost.lights, object.lights)
  check('instancedCopies', instancedCopies, object.instancedCopies)
  return above.length ? { ...cost, note: `${above.join('; ')}.` } : cost
}

/**
 * What the visible scene draws, by kind: each node's `perfCost` (registered kinds), else what a
 * scripted artifact measured (post-merge meshes). Catalog models without either are counted as
 * unestimated. Linked storeys are not multiplied: draws count authored nodes (`sceneLightCost`
 * projects the lights on them).
 */
function frameCost(nodes: SceneNodes, costOf: PerfCostResolver) {
  const byKind = new Map<string, { draws: number; nodes: number }>()
  let draws = 0
  let unestimated = 0
  let waterSurfaces = 0
  const waterIds: string[] = []
  // Items are always read: a scripted artifact measured its own meshes.
  const kinds = [...new Set([...costOf.kinds, 'item'])] as AnyNode['type'][]
  const selected = queryNodes(nodes, { type: kinds }).sort((a, b) => a.id.localeCompare(b.id))
  for (const node of selected) {
    if (!visible(nodes, node) || underLinkedLevel(nodes, node)) continue
    let cost = costOf.cost(node, nodes)
    if (!cost && node.type === 'item') {
      const item = node as ItemNode
      const manifest = item.source?.manifest
      const measured =
        manifest?.stats?.meshes ?? manifest?.lods?.lod0.drawGroups ?? manifest?.parts?.length
      cost =
        manifest && item.source?.kind === 'script'
          ? { drawsEstimate: measured || 1, waterSurfaces: 0, ...itemLights(item) }
          : undefined
      if (!cost) {
        unestimated += 1
        continue
      }
    }
    if (!cost) continue
    draws += cost.drawsEstimate
    waterSurfaces += cost.waterSurfaces
    if (cost.waterSurfaces > 0) waterIds.push(node.id)
    const entry = byKind.get(node.type) ?? { draws: 0, nodes: 0 }
    entry.draws += cost.drawsEstimate
    entry.nodes += 1
    byKind.set(node.type, entry)
  }
  const topKinds = [...byKind]
    .map(([kind, entry]) => ({ kind, ...entry }))
    .sort((a, b) => b.draws - a.draws || a.kind.localeCompare(b.kind))
    .slice(0, 5)
  return { draws, topKinds, unestimated, waterSurfaces, waterIds }
}

function inventory(nodes: SceneNodes, costOf: PerfCostResolver = registryPerfCost()) {
  const scripts = new Map<string, ScriptedNode[]>()
  const artifacts = new Map<string, AssetCost>()
  const animatedIds: string[] = []
  const waterIds: string[] = []
  let visibleItems = 0
  let scriptedItems = 0
  const copiesOf = storeyPlacements(nodes)
  const tierCosts: Record<string, NonNullable<ScriptedNode['source']['manifest']['lods']>> = {}
  const placements = new Map<string, number>()
  const highDetailItems: ItemNode[] = []
  let catalogTriangles = 0
  let expandedLod0Triangles = 0
  let scriptedTriangles = 0
  let reportedMeshes = 0
  let emissiveMeshes = 0
  let transparentMeshes = 0
  let proceduralItems = 0
  let proceduralShapes = 0
  const heavyProcedurals: { nodeId: string; name: string; shapes: number }[] = []
  let instancedCopies = 0
  const staleIds: string[] = []
  const drawn = <T extends AnyNode>(types: T['type'][]) =>
    queryNodes<T>(nodes, { type: types })
      .filter((node) => visible(nodes, node) && !underLinkedLevel(nodes, node))
      .sort((a, b) => a.id.localeCompare(b.id))

  const stairSegments = drawn(['stair-segment']).length

  for (const node of drawn<ProceduralItemNode>(['procedural-item'])) {
    proceduralItems++
    let shapes = 0
    for (const part of node.recipe?.parts ?? []) {
      const count = typeof part?.count === 'number' && part.count > 0 ? part.count : 1
      shapes += (part?.shapes?.length ?? 0) * count
    }
    proceduralShapes += shapes
    if (shapes >= 80) heavyProcedurals.push({ nodeId: node.id, name: node.name || node.id, shapes })
  }

  for (const node of drawn<ItemNode>(['item'])) {
    visibleItems++
    if (baseTriangles(node) > PERF_BUDGET.object.singleTierTriangles.amber)
      highDetailItems.push(node)
    const manifest = node.source?.manifest
    if (
      manifest?.slots?.some((slot) => isWaterSlot(slot.id)) ||
      (node.slots && Object.keys(node.slots).some(isWaterSlot))
    ) {
      const bounds = manifest?.bounds
      const width = bounds ? bounds.max[0] - bounds.min[0] : (node.asset?.dimensions?.[0] ?? 0)
      const depth = bounds ? bounds.max[2] - bounds.min[2] : (node.asset?.dimensions?.[2] ?? 0)
      if (Math.abs(width * (node.scale?.[0] ?? 1) * depth * (node.scale?.[2] ?? 1)) >= 1)
        waterIds.push(node.id)
    }
    if (node.asset?.interactive?.effects?.some((effect) => effect.kind === 'animation'))
      animatedIds.push(node.id)
    const catalog = node.source ? undefined : node.asset?.visualLods
    if (catalog && node.asset.src === catalog.base.url) {
      catalogTriangles += catalog.base.triangles
      expandedLod0Triangles += catalog.base.triangles * copiesOf(node)
    }
  }

  for (const node of drawn(['item', 'window', 'door', 'column', 'stair-segment'])) {
    if (!isScriptedNode(node) || node.source.kind !== 'script' || !node.source.manifest) continue
    const id = node.id
    const copies = copiesOf(node)
    const { script, artifact, manifest } = node.source
    const triangles = baseTriangles(node)
    const meshes = manifest.stats?.meshes ?? 0
    scriptedItems++
    if (artifact && manifest.lods) tierCosts[artifact] = manifest.lods
    placements.set(id, copies)
    instancedCopies += (manifestInstancedCopies(manifest) ?? 0) * copies
    if (!manifest.stats) staleIds.push(id)
    expandedLod0Triangles += triangles * copies
    scriptedTriangles += triangles
    reportedMeshes += meshes
    emissiveMeshes += manifest.stats?.emissiveMeshes ?? 0
    transparentMeshes += manifest.stats?.transparentMeshes ?? 0
    if (script) {
      const group = scripts.get(script) ?? []
      group.push(node)
      scripts.set(script, group)
    }
    if (artifact) {
      const cost = artifacts.get(artifact) ?? {
        nodeId: id,
        name: node.name || id,
        instances: 0,
        triangles: 0,
        meshes: 0,
      }
      cost.instances++
      cost.triangles += triangles
      cost.meshes += meshes
      artifacts.set(artifact, cost)
    }
  }
  // Rank against the limit under most pressure. Equal costs retain sorted node order.
  const pressure = (cost: AssetCost) => Math.max(cost.triangles / 300_000, cost.meshes / 300)
  const topAssets = [...artifacts.values()].sort((a, b) => pressure(b) - pressure(a)).slice(0, 5)
  const topProcedurals = heavyProcedurals.sort((a, b) => b.shapes - a.shapes).slice(0, 5)
  const frame = frameCost(nodes, costOf)
  const lightCost = sceneLightCost(nodes, costOf)
  const { authored, expanded } = lightCost
  // Water items are measured above (footprint of a square metre or more); kinds add their own.
  const waterSurfaces = waterIds.length + frame.waterSurfaces
  const { scene } = PERF_BUDGET
  return {
    scripts,
    highDetailItems,
    placements,
    animatedIds,
    waterIds: [...new Set([...waterIds, ...frame.waterIds])],
    lightCost,
    topProcedurals,
    budget: {
      visibleItems,
      scriptedItems,
      uniqueScripts: scripts.size,
      uniqueArtifacts: artifacts.size,
      scriptedTriangles,
      catalogTriangles,
      authoredLod0Triangles: scriptedTriangles + catalogTriangles,
      expandedLod0Triangles,
      tierCosts,
      reportedMeshes,
      emissiveMeshes,
      transparentMeshes,
      animatedItems: animatedIds.length,
      stairSegments,
      proceduralItems,
      proceduralShapes,
      topAssets,
      /** Pre-batching draw estimate (`perfCost`, else measured script meshes); report-only. */
      draws: {
        estimate: frame.draws,
        topKinds: frame.topKinds,
        unestimatedNodes: frame.unestimated,
      },
      /** Projected, linked storeys included; `authored` only where they repeat a light. */
      lights: { ...expanded, ...(expanded.total > authored.total ? { authored } : {}) },
      waterSurfaces,
      instancedCopies,
      /** script_stale_artifact (info, report-only): scripted nodes compiled before mesh stats. */
      scriptStaleArtifact: { count: staleIds.length, nodeIds: staleIds.slice(0, 5) },
      /** Where each total sits in PERF_BUDGET.scene (strictly above amber / red). */
      bands: {
        scriptedTriangles: perfTier(scriptedTriangles, scene.scriptedTriangles),
        reportedMeshes: perfTier(reportedMeshes, scene.reportedMeshes),
        animatedItems: perfTier(animatedIds.length, scene.animatedItems),
        drawsEstimate: perfTier(frame.draws, scene.drawsEstimate),
        lights: perfTier(expanded.total, scene.lights),
        shadowLights: perfTier(expanded.shadowed, scene.shadowLights),
        waterSurfaces: perfTier(waterSurfaces, scene.waterSurfaces),
      },
    },
  }
}

export function geometryPerformanceBudget(nodes: SceneNodes, costOf?: PerfCostResolver) {
  return inventory(nodes, costOf).budget
}

export function geometryPerfCheckIssues(nodes: SceneNodes): GeometryPerfIssue[] {
  const {
    scripts,
    highDetailItems,
    placements,
    budget,
    animatedIds,
    waterIds,
    lightCost,
    topProcedurals,
  } = inventory(nodes)
  const { object, scene } = PERF_BUDGET
  const issues: GeometryPerfIssue[] = []
  const heavyByArtifact = new Map<string, ScriptedNode[]>()
  for (const group of scripts.values()) {
    const artifacts = new Set<string>()
    for (const node of group) {
      const { artifact, manifest } = node.source
      const { stats } = manifest
      const label = node.name || node.id
      const parts = manifest.parts?.length ?? 0
      if (stats ? stats.meshes > object.drawGroups.red : parts > 24) {
        issues.push({
          type: 'script_excessive_meshes',
          severity: 'warning',
          tier: 'red',
          nodeIds: [node.id],
          message: `${label} has ${stats ? `${stats.meshes} meshes` : `${parts} parts (mesh count unavailable)`}. Consolidate static geometry by material slot and share materials outside loops.`,
        })
      }
      if (stats && stats.emissiveMeshes > object.emissiveMeshes.red) {
        issues.push({
          type: 'script_excessive_emissives',
          severity: 'warning',
          tier: 'red',
          nodeIds: [node.id],
          message: `${label} has ${stats.emissiveMeshes} emissive meshes. Share one emissive material and merge decorative glow primitives, keeping separate meshes for independently dimmable lamps.`,
        })
      }
      const transparentTier = stats
        ? perfTier(stats.transparentMeshes, object.transparentMeshes)
        : 'green'
      if (stats && transparentTier !== 'green') {
        issues.push({
          type: 'script_excessive_transparents',
          severity: severityOf(transparentTier),
          tier: transparentTier,
          nodeIds: [node.id],
          message: `${label} has ${stats.transparentMeshes} transparent meshes. Glass and transparent meshes cannot join opaque scene batches.`,
        })
      }
      if (artifact) artifacts.add(artifact)
      if (artifact && baseTriangles(node) >= 5000) {
        const copies = heavyByArtifact.get(artifact) ?? []
        copies.push(node)
        heavyByArtifact.set(artifact, copies)
      }
    }
    if (group.length >= 4 && artifacts.size >= 3) {
      issues.push({
        type: 'script_duplicate_unshared',
        severity: 'warning',
        tier: 'red',
        nodeIds: group.map((n) => n.id),
        message: `${group.length} instances of ${group[0]!.name || group[0]!.id}'s script use ${artifacts.size} different artifacts. Use duplicate_node to share the artifact where the geometry is identical.`,
      })
    }
  }
  const reported = new Set<string>()
  for (const heavy of heavyByArtifact.values()) {
    const copies = heavy.reduce((sum, n) => sum + (placements.get(n.id) ?? 1), 0)
    const triangles = heavy.reduce(
      (sum, n) => sum + baseTriangles(n) * (placements.get(n.id) ?? 1),
      0,
    )
    const tier = perfTier(triangles, scene.repeatedAssetTriangles)
    if (copies < 4 || tier === 'green') continue
    const missing = heavy.filter((node) => visualLodGap(node))
    if (!missing.length) continue
    for (const node of missing) reported.add(node.id)
    issues.push({
      type: 'script_repeated_heavy_asset',
      severity: severityOf(tier),
      tier,
      nodeIds: missing.map((n) => n.id),
      message: `${copies} copies of ${heavy[0]!.name || heavy[0]!.id} already share one artifact and contribute ${triangles} triangles. ${visualLodGap(missing[0]!)}`,
    })
  }
  const gaps = new Map<string, GeometryPerfIssue>()
  for (const node of highDetailItems) {
    if (reported.has(node.id)) continue
    const reason = visualLodGap(node)
    if (!reason) continue
    const triangles = baseTriangles(node)
    const key = `${node.source?.artifact ?? node.asset.visualLods?.base.hash}:${triangles}:${reason}`
    const existing = gaps.get(key)
    if (existing) {
      existing.nodeIds.push(node.id)
      continue
    }
    const tier = triangles > object.singleTierTriangles.red ? 'red' : 'amber'
    gaps.set(key, {
      type: 'item_missing_visual_lod',
      tier,
      severity: severityOf(tier),
      nodeIds: [node.id],
      message: `${node.name || node.asset.name || node.id} has ${triangles} LOD0 triangles and no usable cheaper mesh. ${reason}`,
    })
  }
  const sceneTiers = [
    perfTier(budget.scriptedTriangles, scene.scriptedTriangles),
    perfTier(budget.reportedMeshes, scene.reportedMeshes),
    perfTier(budget.animatedItems, scene.animatedItems),
  ]
  if (sceneTiers.some((tier) => tier !== 'green')) {
    const tier = sceneTiers.includes('red') ? 'red' : 'amber'
    const assets = budget.topAssets.map(
      (a) => `${a.name} ×${a.instances} (${a.triangles} triangles, ${a.meshes} reported meshes)`,
    )
    if (budget.animatedItems > scene.animatedItems.amber)
      assets.push(`animated items include ${animatedIds.slice(0, 5).join(', ')}`)
    issues.push({
      type: 'scene_geometry_budget_heavy',
      severity: severityOf(tier),
      tier,
      nodeIds: [...new Set([...budget.topAssets.map((a) => a.nodeId), ...animatedIds.slice(0, 5)])],
      message: `Scene geometry totals ${budget.scriptedTriangles} scripted triangles, ${budget.reportedMeshes} reported meshes and ${budget.animatedItems} animation-effect items. Top contributors: ${assets.join('; ')}.`,
    })
  }
  if (budget.waterSurfaces > scene.waterSurfaces.red) {
    issues.push({
      type: 'scene_excessive_water_reflectors',
      severity: 'warning',
      tier: 'red',
      nodeIds: waterIds,
      message: `${budget.waterSurfaces} large water surfaces are visible. Each active planar reflector adds a full mirrored scene pass. Consolidate coplanar water surfaces.`,
    })
  }
  const { authored, expanded, shadowNodeIds } = lightCost
  if (expanded.shadowed > scene.shadowLights.red) {
    const scripted = shadowNodeIds.every((id) => isScriptedNode(nodes[id])) ? 'scripted ' : ''
    const repeated =
      expanded.shadowed > authored.shadowed
        ? ` (${authored.shadowed} authored, the rest projected on linked storeys)`
        : ''
    issues.push({
      type: 'scene_excessive_shadow_lights',
      severity: 'warning',
      tier: 'red',
      nodeIds: shadowNodeIds,
      message: `${expanded.shadowed} visible ${scripted}lights request shadows${repeated}. Reserve castShadow = true for hero lights.`,
    })
  }
  const proceduralTier = perfTier(budget.proceduralShapes, scene.proceduralShapes)
  if (proceduralTier !== 'green' || topProcedurals.length > 0) {
    const tier = proceduralTier === 'red' ? 'red' : 'amber'
    const heavyList = topProcedurals.map((p) => `${p.name} (${p.shapes} shapes)`).join('; ')
    issues.push({
      type: 'procedural_geometry_budget_heavy',
      severity: severityOf(tier),
      tier,
      nodeIds: topProcedurals.map((p) => p.nodeId),
      message: `Scene contains ${budget.proceduralItems} visible procedural recipe items totaling ${budget.proceduralShapes} primitives${heavyList ? ` (heaviest: ${heavyList})` : ''}. Prefer textured catalog/scripted hero assets for foreground centerpiece props.`,
    })
  }
  issues.push(...gaps.values(), ...duplicateUnlinkedLevelIssues(nodes), ...missingRoomIssues(nodes))
  return issues
}

registerSceneCheck({ name: 'geometry performance checks', order: 78, run: geometryPerfCheckIssues })
registerSceneReport({
  name: 'geometry performance budget',
  run: (nodes) => ({ geometryBudget: geometryPerformanceBudget(nodes) }),
})
