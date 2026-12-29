import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  getLevelElevations,
  nodeRegistry,
  sceneRegistry,
  terrainFieldOf,
  terrainOverFloorCuts,
  terrainOverFloors,
} from '@pascal-app/core'
import * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import { isEdited } from '../../../lib/live-edits'
import { installedContribution } from '../../../lib/viewer-contribution'
import { applyWorldMatrixPreservingWinding } from './collider-geometry'
import { isColliderVisible, isGenericColliderNode, type SceneNodes } from './collider-nodes'
import { CollisionIndex } from './collision-index'
import { compiledMeshes, ownBounds } from './compiled-parts'
import { buildFloorCutSkirtColliderGeometry } from './floor-cut-skirts'
import {
  createLevelFallbackFloorGeometry,
  createSiteGroundColliderGeometry,
  groundOpenings,
} from './ground-colliders'
import { cutGroundCollider } from './ground-holes'
import { linkedFrames } from './linked-level-colliders'
import { colliderGeometry, sourceMeshes } from './node-collider-parts'
import { hasNoSolid } from './opening-colliders'
import { siteObstacles } from './site-obstacles'
import { createTileColliderGeometry, terrainColliderTiles } from './terrain-collider-tiles'

type SiteNode = Extract<AnyNode, { type: 'site' }>

export type ColliderSource = {
  compiled?: CompilerStandIn
  geometry?: THREE.BufferGeometry
  furnish?: boolean
  /** Which meshes of a `compiled` node are only drawn. */
  excluded?: (name: string) => boolean
  build?: () => THREE.BufferGeometry | null
  extract?: () => Generator<true, THREE.BufferGeometry | null>
  /** An open sheet the solver must not close into a solid: terrain, a cliff's face, a bed's soil. */
  terrain?: boolean
}

// Compiled bounds already include preview and storey transforms. Keep remote
// storeys as boxes until an actual walk cell or elevator ticket overlaps them.
export function* queryColliderSources(index: CollisionIndex<ColliderSource>, box: THREE.Box3) {
  for (const hit of index.query(box)) {
    const root = hit.source.compiled
    if (!root) {
      yield hit
      continue
    }
    for (const mesh of compiledMeshes(root)) {
      yield
      const geometry = yield* colliderGeometry(mesh, hit.source.excluded)
      if (!geometry) continue
      // The hit supplies the linked-level delta, if any, in world space.
      const matrix = new THREE.Matrix4().multiplyMatrices(hit.matrix, mesh.matrixWorld)
      if (geometry.boundingBox!.clone().applyMatrix4(matrix).intersectsBox(box))
        yield {
          source: { geometry, furnish: hit.source.furnish, terrain: hit.source.terrain },
          matrix,
        }
    }
  }
}

/**
 * The ground of a Site, which goes when the Site is hidden. What stands on it is indexed apart. Leaves
 * the matrix of its `root` up to date.
 */
function* indexSiteGround(
  site: SiteNode,
  nodes: SceneNodes,
  root: THREE.Object3D,
  index: CollisionIndex<ColliderSource>,
  addGeometry: (geometry: THREE.BufferGeometry | null) => void,
) {
  const field = terrainFieldOf(site, nodes)
  if (!field || field.cols < 2 || field.rows < 2) {
    addGeometry(createSiteGroundColliderGeometry(site, nodes))
    return
  }
  root.updateWorldMatrix(true, false)
  const matrix = root.matrixWorld.clone()
  const cuts = [...groundOpenings(nodes, field), ...terrainOverFloors(nodes)]
  const skirt = buildFloorCutSkirtColliderGeometry(terrainOverFloorCuts(nodes), field)
  if (skirt) {
    applyWorldMatrixPreservingWinding(skirt, matrix)
    addGeometry(skirt)
    yield
  }
  for (const tile of terrainColliderTiles(field)) {
    const bounds = tile.bounds.clone().applyMatrix4(matrix)
    bounds.min.y = -Number.MAX_VALUE
    bounds.max.y = Number.MAX_VALUE
    index.add(
      bounds,
      {
        terrain: true,
        build() {
          const geometry = cutGroundCollider(createTileColliderGeometry(field, tile), cuts)
          applyWorldMatrixPreservingWinding(geometry, matrix)
          return geometry
        },
      },
      new THREE.Matrix4(),
    )
    yield
  }
}

function* indexSiteObstacles(
  site: SiteNode,
  nodes: SceneNodes,
  matrix: THREE.Matrix4,
  index: CollisionIndex<ColliderSource>,
) {
  for (const { node, bounds, surface, extract } of siteObstacles(site.id, nodes)) {
    yield
    if (!isColliderVisible(node, nodes)) continue
    const source: ColliderSource = {
      terrain: surface,
      *extract() {
        const part = yield* extract()
        if (part) applyWorldMatrixPreservingWinding(part, matrix)
        return part
      },
    }
    index.add(bounds.clone().applyMatrix4(matrix), source, new THREE.Matrix4())
  }
}

export function* indexColliderSources(
  nodes: SceneNodes,
  index: CollisionIndex<ColliderSource>,
  owned: Set<THREE.BufferGeometry>,
) {
  const copies = []
  const templates = new Map<string, CollisionIndex<ColliderSource>>()
  for (const frame of linkedFrames(nodes)) {
    copies.push(frame)
    if (!templates.has(frame.linked.prototype.id))
      templates.set(frame.linked.prototype.id, new CollisionIndex())
    yield
  }
  const boundaries = new Set<THREE.Object3D>()
  const ids: string[] = []
  for (const [id, root] of sceneRegistry.nodes) {
    const node = nodes[id as AnyNodeId]
    if (node && isGenericColliderNode(node) && !hasNoSolid(node)) {
      boundaries.add(root)
      // The driven car is a collider of its own, wherever it is left.
      if (isEdited(id)) ids.push(id)
    }
    yield
  }
  for (const id of ids) {
    yield
    const node = nodes[id as AnyNodeId]
    const root = sceneRegistry.nodes.get(id)
    if (!node || !root) continue
    const level = findLevelAncestorId(node.id, nodes)
    const template = level && templates.get(level)
    const visible = isColliderVisible(node, nodes)
    if (!visible && !(template && isColliderVisible(node, nodes, level))) continue
    const furnish = nodeRegistry.forNode(node)?.category === 'furnish'
    const contribution = installedContribution(node)
    const excluded = contribution?.excludedColliderMeshes
    const terrain = contribution?.siteGround === 'sheet'
    if (root instanceof CompilerStandIn) {
      const bounds = ownBounds(root)
      if (bounds.isEmpty()) continue
      const source = { compiled: root, furnish, excluded, terrain }
      const matrix = new THREE.Matrix4()
      if (visible) index.add(bounds, source, matrix)
      if (template) template.add(bounds, source, matrix)
      continue
    }
    for (const mesh of sourceMeshes(root, boundaries)) {
      yield
      const geometry = yield* colliderGeometry(mesh, excluded)
      if (!geometry || !mesh) continue
      const source = { geometry, furnish, terrain }
      const matrix = mesh.matrixWorld.clone()
      const bounds = geometry.boundingBox!.clone().applyMatrix4(matrix)
      if (visible) index.add(bounds, source, matrix)
      if (template) template.add(bounds, source, matrix)
    }
  }
  for (const { linked, delta } of copies) {
    index.place(templates.get(linked.prototype.id)!, delta)
    yield
  }
  const addGeometry = (geometry: THREE.BufferGeometry | null) => {
    if (!geometry) return
    owned.add(geometry)
    geometry.computeBoundingBox()
    index.add(geometry.boundingBox!, { build: () => geometry }, new THREE.Matrix4())
  }
  const elevations = getLevelElevations(nodes)
  for (const levelId of sceneRegistry.byType.level!) {
    const level = nodes[levelId as AnyNodeId]
    if (level?.type === 'level' && elevations.get(level.id)?.baseY === 0)
      addGeometry(createLevelFallbackFloorGeometry(level, nodes))
    yield
  }
  for (const id of sceneRegistry.byType.site ?? []) {
    const site = nodes[id as AnyNodeId]
    const root = sceneRegistry.nodes.get(id)
    if (site?.type !== 'site' || !root) continue
    if (isColliderVisible(site, nodes))
      yield* indexSiteGround(site, nodes, root, index, addGeometry)
    else root.updateWorldMatrix(true, false)
    yield* indexSiteObstacles(site, nodes, root.matrixWorld.clone(), index)
  }
}
