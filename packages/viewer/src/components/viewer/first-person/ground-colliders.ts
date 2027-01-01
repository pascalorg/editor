import {
  type AnyNode,
  type AnyNodeId,
  computeSceneBoundsXZ,
  coveredBelowGradeFootprints,
  getLevelElevations,
  isNativeSlab,
  resolveLinkedLevelPrototype,
  sceneRegistry,
  terrainFieldOf,
  terrainOverFloorCuts,
  terrainOverFloors,
} from '@pascal-app/core'
import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { nodesOfSite } from '../../../lib/site-nodes'
import { applyWorldMatrixPreservingWinding, createBoxColliderGeometry } from './collider-geometry'
import { isColliderVisible, type SceneNodes } from './collider-nodes'
import { buildFloorCutSkirtColliderGeometry } from './floor-cut-skirts'
import type { GroundHole } from './ground-hole-rims'
import { cutGroundCollider } from './ground-holes'
import { dugGroundOpenings } from './ground-openings'
import { linkedPlanMatrix } from './linked-level-colliders'
import { siteObstacles } from './site-obstacles'
import { createTerrainColliderGeometry } from './terrain-collider'

type LevelNode = Extract<AnyNode, { type: 'level' }>
type SiteNode = Extract<AnyNode, { type: 'site' }>

export const LEVEL_FALLBACK_FLOOR_THICKNESS = 0.08
const LEVEL_FALLBACK_FLOOR_PADDING = 2
const LEVEL_FALLBACK_FLOOR_MIN_SIZE = 30
const SITE_GROUND_COLLIDER_MIN_SIZE = 2000

function getVisibleLevelChildren(level: LevelNode, nodes: SceneNodes) {
  return (level.children ?? [])
    .map((childId) => nodes[childId as AnyNodeId])
    .filter((child): child is AnyNode => Boolean(child && child.visible !== false))
}

/** The Site a level stands on; a detached building inherits a Site only when there is a sole one. */
function siteOf(level: LevelNode, nodes: SceneNodes): SiteNode | undefined {
  const sites = sceneRegistry.byType.site ?? new Set<string>()
  let id: string | null | undefined = level.parentId
  for (let depth = 0; id && depth < 16; depth++) {
    if (sites.has(id)) return nodes[id as AnyNodeId] as SiteNode | undefined
    id = nodes[id as AnyNodeId]?.parentId
  }
  if (sites.size !== 1) return undefined
  const [sole] = sites
  return nodes[sole as AnyNodeId] as SiteNode | undefined
}

/** The plate that holds the walker on a level with no slab yet, in the plan of its `frame`. */
export function levelFallbackPlate(level: LevelNode, nodes: SceneNodes) {
  const linked = level.instanceOf && resolveLinkedLevelPrototype(nodes, level)
  const footprint = linked?.prototype ?? level
  // Hiding an authored slab must not replace it with a synthetic floor.
  if ((footprint.children ?? []).some((id) => isNativeSlab(nodes[id]))) return null
  const children = getVisibleLevelChildren(footprint, nodes)

  const levelObject = sceneRegistry.nodes.get(level.id)
  if (!levelObject) return null

  const bounds = computeSceneBoundsXZ(children)
  const site = siteOf(level, nodes)
  const field = site && isColliderVisible(site, nodes) ? terrainFieldOf(site, nodes) : null
  // Shaped ground holds the walker by itself, and a plate past the house would span what is cut in it.
  if (field && !bounds) return null
  const [centerX, centerZ] = bounds?.center ?? [0, 0]
  const [boundsWidth, boundsDepth] = bounds?.size ?? [0, 0]
  const sizeFor = (extent: number) =>
    field
      ? extent
      : Math.max(extent + LEVEL_FALLBACK_FLOOR_PADDING * 2, LEVEL_FALLBACK_FLOOR_MIN_SIZE)
  const width = sizeFor(boundsWidth)
  const depth = sizeFor(boundsDepth)

  levelObject.updateWorldMatrix(true, false)
  const frame = linked
    ? levelObject.matrixWorld.clone().multiply(linkedPlanMatrix(linked))
    : levelObject.matrixWorld
  return { center: [centerX, centerZ], size: [width, depth], frame, site, field } as const
}

export function createLevelFallbackFloorGeometry(level: LevelNode, nodes: SceneNodes) {
  const plate = isColliderVisible(level, nodes) ? levelFallbackPlate(level, nodes) : null
  if (!plate) return null
  const { center, size, frame, site, field } = plate
  const geometry = createBoxColliderGeometry(size[0], LEVEL_FALLBACK_FLOOR_THICKNESS, size[1])
  geometry.applyMatrix4(
    new THREE.Matrix4().makeTranslation(center[0], -LEVEL_FALLBACK_FLOOR_THICKNESS / 2, center[1]),
  )
  applyWorldMatrixPreservingWinding(geometry, frame)
  const dug =
    site && isColliderVisible(site, nodes)
      ? dugGroundOpenings(nodesOfSite(nodes, site.id), field)
      : []
  const siteObject = site && sceneRegistry.nodes.get(site.id)
  if (!siteObject || dug.length === 0) return geometry
  siteObject.updateWorldMatrix(true, false)
  applyWorldMatrixPreservingWinding(geometry, siteObject.matrixWorld.clone().invert())
  const cut = cutGroundCollider(
    geometry,
    dug.map(({ ring }) => ({ ring })),
  )
  applyWorldMatrixPreservingWinding(cut, siteObject.matrixWorld)
  return cut
}

export function collectLevelFallbackFloorGeometries(nodes: SceneNodes) {
  const geometries: THREE.BufferGeometry[] = []
  const levelElevations = getLevelElevations(nodes)

  for (const levelId of sceneRegistry.byType.level!) {
    const node = nodes[levelId as AnyNodeId]
    if (node?.type !== 'level') continue
    if (levelElevations.get(node.id)?.baseY !== 0) continue

    const geometry = createLevelFallbackFloorGeometry(node, nodes)
    if (geometry) geometries.push(geometry)
  }

  return geometries
}

// The visible ground is the site node's ground mesh, but `site` is a `site`
// category node and therefore excluded from the generic collider sweep. Without
// a dedicated collider, a spawn on the bare ground (no slab, or not parented to
// a level that triggers the per-level fallback) has no floor to stand on and the
// walkthrough player falls through. Derive a thin ground slab from node data (not
// the rendered mesh) so it exists regardless of geometry-mount timing. The slab
// is effectively unbounded (not sized to the site polygon): the ground plane must
// keep holding the player up even after they step past the site boundary,
// otherwise they fall below the ground plane into the void.
//
// A sculpted site takes the terrain path instead: the flat slab would hold the
// player at the datum inside an excavation and bury them inside a hill. Derived
// from the field rather than the rendered terrain mesh for the same
// mount-timing reason as the flat slab.
//
// Either way the ground is cut open over what the house covers of its basement
// (`coveredBelowGradeFootprints`, the rings the ground is drawn open over): a sheet
// across the stairwell would hold the player at grade on the way down, with the
// stair and the basement's floor below it. The house covers that part, so it is cut
// whatever the view does with the ground; past it the ground is walked on as before.
/**
 * All that the ground of `site` stands open over: covered basements, what is dug into it, sunken
 * floors, and the skirt that closes its rim round those. Only what stands on that Site opens it.
 */
export function groundOpenings(
  site: SiteNode,
  nodes: SceneNodes,
  field: ReturnType<typeof terrainFieldOf>,
): { holes: GroundHole[]; skirt: THREE.BufferGeometry | null } {
  const own = nodesOfSite(nodes, site.id) as SceneNodes
  const floors = field ? terrainOverFloors(own) : []
  return {
    holes: [
      ...[...coveredBelowGradeFootprints(own), ...floors].map((ring) => ({ ring })),
      ...dugGroundOpenings(own, field),
    ],
    skirt: field ? buildFloorCutSkirtColliderGeometry(terrainOverFloorCuts(own), field) : null,
  }
}

export function createSiteGroundColliderGeometry(site: SiteNode, nodes: SceneNodes) {
  if (!isColliderVisible(site, nodes)) return null

  const siteObject = sceneRegistry.nodes.get(site.id)
  if (!siteObject) return null

  const field = terrainFieldOf(site, nodes)
  const { holes, skirt: floorSkirt } = groundOpenings(site, nodes, field)
  if (field) {
    const terrainGeometry = createTerrainColliderGeometry(field)
    if (terrainGeometry) {
      const cut = cutGroundCollider(terrainGeometry, holes)
      let combined = cut
      if (floorSkirt) {
        const merged = mergeGeometries([cut, floorSkirt], false)
        floorSkirt.dispose()
        if (merged) {
          cut.dispose()
          combined = merged
        }
      }
      siteObject.updateWorldMatrix(true, false)
      applyWorldMatrixPreservingWinding(combined, siteObject.matrixWorld)
      return combined
    }
  }

  const bounds = computeSceneBoundsXZ(nodes)
  const [centerX, centerZ] = bounds?.center ?? [0, 0]
  const [boundsWidth, boundsDepth] = bounds?.size ?? [0, 0]
  const width = Math.max(
    boundsWidth + LEVEL_FALLBACK_FLOOR_PADDING * 2,
    SITE_GROUND_COLLIDER_MIN_SIZE,
  )
  const depth = Math.max(
    boundsDepth + LEVEL_FALLBACK_FLOOR_PADDING * 2,
    SITE_GROUND_COLLIDER_MIN_SIZE,
  )

  const geometry = createBoxColliderGeometry(width, LEVEL_FALLBACK_FLOOR_THICKNESS, depth)

  siteObject.updateWorldMatrix(true, false)
  geometry.applyMatrix4(
    new THREE.Matrix4().makeTranslation(centerX, -LEVEL_FALLBACK_FLOOR_THICKNESS / 2, centerZ),
  )
  const cut = cutGroundCollider(geometry, holes)
  applyWorldMatrixPreservingWinding(cut, siteObject.matrixWorld)
  return cut
}

export function collectSiteGroundColliderGeometries(nodes: SceneNodes) {
  const geometries: THREE.BufferGeometry[] = []

  for (const siteId of sceneRegistry.byType.site ?? []) {
    const node = nodes[siteId as AnyNodeId]
    if (node?.type !== 'site') continue

    const geometry = createSiteGroundColliderGeometry(node, nodes)
    if (geometry) geometries.push(geometry)
  }

  return geometries
}

export function collectSiteObstacleGeometries(nodes: SceneNodes) {
  const geometries: THREE.BufferGeometry[] = []
  for (const siteId of sceneRegistry.byType.site ?? []) {
    const root = sceneRegistry.nodes.get(siteId)
    if (!root) continue
    root.updateWorldMatrix(true, false)
    for (const { node, extract } of siteObstacles(siteId, nodes)) {
      if (!isColliderVisible(node, nodes)) continue
      const shape = extract()
      let part = shape.next()
      while (!part.done) part = shape.next()
      if (!part.value) continue
      applyWorldMatrixPreservingWinding(part.value, root.matrixWorld)
      geometries.push(part.value)
    }
  }
  return geometries
}
