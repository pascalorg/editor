import {
  type AnyNode,
  type AnyNodeId,
  computeSceneBoundsXZ,
  coveredBelowGradeFootprints,
  getLevelElevations,
  isNativeSlab,
  nodeRegistry,
  type Revision,
  sceneRegistry,
  terrainFieldOf,
  useScene,
} from '@pascal-app/core'
import * as THREE from 'three'
import type { CompilerStandIn } from '../../../engine/compiler/stand-in'
import {
  collectColliderGeometriesFromNode,
  collectCompiledColliderGeometries,
  createBoxColliderGeometry,
  createColliderMesh,
  disposeColliderMesh,
  fillColliderMesh,
  isEffectivelyVisible,
} from './collider-geometry'
import { cutGroundCollider } from './ground-holes'
import { collectOpeningColliderGeometries, hasNoSolid, isOpening } from './opening-colliders'
import { createTerrainColliderGeometry } from './terrain-collider'

const COLLIDER_NODE_CATEGORIES = new Set(['structure', 'furnish'])
const DEDICATED_COLLIDER_NODE_TYPES = new Set<AnyNode['type']>(['elevator'])
const DOWN = new THREE.Vector3(0, -1, 0)
const UP = new THREE.Vector3(0, 1, 0)
const SPAWN_EYE_HEIGHT = 1.65
const RAYCAST_CLEARANCE = 25
const LEVEL_FALLBACK_FLOOR_THICKNESS = 0.08
const LEVEL_FALLBACK_FLOOR_PADDING = 2
const LEVEL_FALLBACK_FLOOR_MIN_SIZE = 30
const SITE_GROUND_COLLIDER_MIN_SIZE = 2000

export const FIRST_PERSON_SPAWN_EYE_HEIGHT = SPAWN_EYE_HEIGHT

export type FirstPersonColliderWorld = {
  revision: Revision
  /** The house and the ground. A ray cast at it meets the openings too. */
  mesh: THREE.Mesh
  /** The doors and windows, as they stood when they were last read. */
  openings: THREE.Mesh
  /** Reads the doors and windows again, after one of them moved. The rest of the house stands. */
  refreshOpenings: () => void
  bounds: THREE.Box3 | null
  dispose: () => void
}

export type FirstPersonSpawn = {
  position: [number, number, number]
  yaw: number
}

type LevelNode = Extract<AnyNode, { type: 'level' }>
type SiteNode = Extract<AnyNode, { type: 'site' }>
type SceneNodes = ReturnType<typeof useScene.getState>['nodes']

function isGenericColliderNode(node: AnyNode) {
  if (node.visible === false) return false
  if (DEDICATED_COLLIDER_NODE_TYPES.has(node.type)) return false
  const def = nodeRegistry.forNode(node)
  // Ceilings are a transparent mount surface for fixtures (lights, fans), not a
  // walkable or blocking structure — the walkthrough player must pass through
  // them rather than be held up as if standing on a floor slab.
  if (def?.surfaceRole === 'ceiling') return false
  return COLLIDER_NODE_CATEGORIES.has(def?.category ?? '')
}

function getVisibleLevelChildren(level: LevelNode, nodes: SceneNodes) {
  return level.children
    .map((childId) => nodes[childId as AnyNodeId])
    .filter((child): child is AnyNode => Boolean(child && child.visible !== false))
}

function createLevelFallbackFloorGeometry(level: LevelNode, nodes: SceneNodes) {
  if (level.visible === false) return null

  const children = getVisibleLevelChildren(level, nodes)
  if (children.some((child) => isNativeSlab(child))) return null

  const levelObject = sceneRegistry.nodes.get(level.id)
  if (!levelObject?.visible) return null

  const bounds = computeSceneBoundsXZ(children)
  const [centerX, centerZ] = bounds?.center ?? [0, 0]
  const [boundsWidth, boundsDepth] = bounds?.size ?? [0, 0]
  const width = Math.max(
    boundsWidth + LEVEL_FALLBACK_FLOOR_PADDING * 2,
    LEVEL_FALLBACK_FLOOR_MIN_SIZE,
  )
  const depth = Math.max(
    boundsDepth + LEVEL_FALLBACK_FLOOR_PADDING * 2,
    LEVEL_FALLBACK_FLOOR_MIN_SIZE,
  )

  const geometry = createBoxColliderGeometry(width, LEVEL_FALLBACK_FLOOR_THICKNESS, depth)

  levelObject.updateWorldMatrix(true, false)
  geometry.applyMatrix4(
    new THREE.Matrix4().makeTranslation(centerX, -LEVEL_FALLBACK_FLOOR_THICKNESS / 2, centerZ),
  )
  geometry.applyMatrix4(levelObject.matrixWorld)
  return geometry
}

function collectLevelFallbackFloorGeometries(nodes: SceneNodes) {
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
function createSiteGroundColliderGeometry(site: SiteNode, nodes: SceneNodes) {
  if (site.visible === false) return null

  const siteObject = sceneRegistry.nodes.get(site.id)
  if (!siteObject?.visible) return null

  const covered = coveredBelowGradeFootprints(nodes)

  const field = terrainFieldOf(site)
  if (field) {
    const terrainGeometry = createTerrainColliderGeometry(field)
    if (terrainGeometry) {
      const cut = cutGroundCollider(terrainGeometry, covered)
      siteObject.updateWorldMatrix(true, false)
      cut.applyMatrix4(siteObject.matrixWorld)
      return cut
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
  const cut = cutGroundCollider(geometry, covered)
  cut.applyMatrix4(siteObject.matrixWorld)
  return cut
}

function collectSiteGroundColliderGeometries(nodes: SceneNodes) {
  const geometries: THREE.BufferGeometry[] = []

  for (const siteId of sceneRegistry.byType.site ?? []) {
    const node = nodes[siteId as AnyNodeId]
    if (node?.type !== 'site') continue

    const geometry = createSiteGroundColliderGeometry(node, nodes)
    if (geometry) geometries.push(geometry)
  }

  return geometries
}

function buildRegisteredColliderNodeIds(nodes: SceneNodes) {
  const nodeIds = new Set<string>()

  for (const nodeId of sceneRegistry.nodes.keys()) {
    const node = nodes[nodeId as AnyNodeId]
    if (!node || !isGenericColliderNode(node)) continue
    if (hasNoSolid(node)) continue
    nodeIds.add(nodeId)
  }

  return nodeIds
}

function collectOpenings(): THREE.BufferGeometry[] {
  const { nodes } = useScene.getState()
  return [...(sceneRegistry.byType.door ?? []), ...(sceneRegistry.byType.window ?? [])].flatMap(
    (nodeId) => {
      const node = nodes[nodeId as AnyNodeId]
      if (!node || !isOpening(node) || !isGenericColliderNode(node) || hasNoSolid(node)) return []
      return collectOpeningColliderGeometries(node)
    },
  )
}

export function buildFirstPersonColliderWorldFromRegistry(): FirstPersonColliderWorld | null {
  const revision = useScene.document.revision()
  const nodes = useScene.getState().nodes
  const geometries: THREE.BufferGeometry[] = []
  const visitedMeshes = new WeakSet<THREE.Object3D>()
  const registeredColliderNodeIds = buildRegisteredColliderNodeIds(nodes)
  const registeredObjectIds = new Map<THREE.Object3D, string>()

  for (const [nodeId, object] of sceneRegistry.nodes) {
    registeredObjectIds.set(object, nodeId)
  }

  for (const nodeId of registeredColliderNodeIds) {
    const node = nodes[nodeId as AnyNodeId]
    if (!node || isOpening(node)) continue

    const root = sceneRegistry.nodes.get(nodeId)
    if (!root) continue

    // Registered objects can sit inside a hidden wrapper (roof segments
    // under `segments-wrapper`) — the per-node traversal starts AT the
    // object, so the ancestor chain must be checked here.
    if (!isEffectivelyVisible(root)) continue

    if (root.userData.compilerStandIn) {
      geometries.push(...collectCompiledColliderGeometries(root as CompilerStandIn, nodeId))
      continue
    }
    root.updateMatrixWorld(true)
    geometries.push(
      ...collectColliderGeometriesFromNode(
        root,
        nodeId,
        visitedMeshes,
        registeredObjectIds,
        registeredColliderNodeIds,
      ),
    )
  }

  geometries.push(...collectLevelFallbackFloorGeometries(nodes))
  geometries.push(...collectSiteGroundColliderGeometries(nodes))

  const mesh = createColliderMesh()
  const openings = createColliderMesh()
  fillColliderMesh(mesh, geometries)
  fillColliderMesh(openings, collectOpenings())
  if (!mesh.visible && !openings.visible) return null

  const castAtHouse = mesh.raycast
  mesh.raycast = (raycaster, hits) => {
    if (mesh.visible) castAtHouse.call(mesh, raycaster, hits)
    if (openings.visible) openings.raycast(raycaster, hits)
  }

  const bounds = new THREE.Box3()
  for (const { geometry } of [mesh, openings])
    if (geometry.boundingBox) bounds.union(geometry.boundingBox)

  return {
    revision,
    mesh,
    openings,
    bounds,
    refreshOpenings: () => fillColliderMesh(openings, collectOpenings()),
    dispose: () => {
      disposeColliderMesh(mesh)
      disposeColliderMesh(openings)
    },
  }
}

export function deriveFirstPersonSpawn(
  camera: THREE.Camera,
  world: FirstPersonColliderWorld,
): FirstPersonSpawn {
  const direction = new THREE.Vector3()
  camera.getWorldDirection(direction)
  direction.y = 0
  if (direction.lengthSq() < 1e-6) {
    direction.set(0, 0, -1)
  } else {
    direction.normalize()
  }

  const yaw = Math.atan2(-direction.x, -direction.z)
  const raycaster = new THREE.Raycaster()
  const candidates: Array<[number, number]> = [[camera.position.x, camera.position.z]]

  const boundsCenter = world.bounds?.getCenter(new THREE.Vector3())
  if (boundsCenter) {
    candidates.push([boundsCenter.x, boundsCenter.z])
  }

  for (const [x, z] of candidates) {
    const topY =
      Math.max(world.bounds?.max.y ?? camera.position.y, camera.position.y) + RAYCAST_CLEARANCE
    raycaster.set(new THREE.Vector3(x, topY, z), DOWN)
    const intersections = raycaster.intersectObject(world.mesh, false)
    const hit = intersections.find((intersection) => {
      if (!intersection.face) return true
      const normal = intersection.face.normal.clone().transformDirection(world.mesh.matrixWorld)
      return normal.dot(UP) > 0.2
    })

    if (hit) {
      return {
        position: [hit.point.x, hit.point.y + SPAWN_EYE_HEIGHT, hit.point.z],
        yaw,
      }
    }
  }

  return {
    position: [camera.position.x, Math.max(camera.position.y, SPAWN_EYE_HEIGHT), camera.position.z],
    yaw,
  }
}
