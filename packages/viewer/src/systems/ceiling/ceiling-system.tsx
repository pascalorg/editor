import {
  type AnyNodeId,
  CEILING_DRAW_OFFSET,
  CEILING_RIBS_ROLE,
  CEILING_RIBS_SLOT_DEFAULT,
  CEILING_SURFACE_ROLE,
  type CeilingNode,
  type CeilingOrnaments,
  type CeilingSurfaceCell,
  ceilingCapLift,
  ceilingOrnaments,
  ceilingPaintRegions,
  computeCeilingSurfaceCells,
  dirtyNodeIdsForKind,
  getDrawnNode,
  nodeGeometryChanged,
  resolveCeilingHeight,
  resolveCeilingVault,
  sceneRegistry,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { useFrame } from '@react-three/fiber'
import { useEffect } from 'react'
import * as THREE from 'three'
import { forEachDirtyMount } from '../../lib/dirty-mounts'
import { liveFrameNodes } from '../../lib/element-group-transform'
import { sameGeometryShape } from '../../lib/geometry-shape-hash'
import { subscribeLiveOverrideChanges } from '../../lib/live-override-changes'
import {
  bumpLegacyGeometryRevision,
  notifyNodeGeometryRebuilt,
} from '../geometry/geometry-rebuild-notifications'
import { mergeSurfaceHolePolygons } from '../surface-hole-geometry'
import {
  buildPlainCeilingGeometry,
  CEILING_CAP_MESH,
  CEILING_FRAME_MESH,
  CEILING_MEDALLION_MESH,
  CEILING_REGION_MESH,
  collectCeilingHoles,
  flatCeilingGeometry,
  generateCeilingGeometry,
  plainPartToOwnedGeometry,
} from './ceiling-recipe'

export { CEILING_CAP_MESH, CEILING_REGION_MESH, generateCeilingGeometry }

/** Name of the child mesh that draws every rib of a barrel vault. */
export const CEILING_RIBS_MESH = 'ceiling-ribs'

/**
 * The material a ceiling draws a region finish with. The ceiling's renderer
 * owns materials (theme, textures, scene materials) and leaves this on the
 * registered mesh; the system builds geometry and asks it.
 */
export type CeilingRegionMaterial = (finish: CeilingSurfaceCell['finish']) => THREE.Material

/** The same for a medallion or a frame, whose faces look down into the room. */
export type CeilingOrnamentMaterial = (finish: string | undefined) => THREE.Material

type SceneNodes = ReturnType<typeof useScene.getState>['nodes']

// ============================================================================
// CEILING SYSTEM
// ============================================================================

export const CeilingSystem = () => {
  const clearDirty = useScene((state) => state.clearDirty)

  // Live override on a ceiling or its linked zone marks the ceiling dirty on
  // both set and clear so drags/resizes update without zustand scene writes.
  useEffect(
    () =>
      subscribeLiveOverrideChanges((changedIds) => {
        const dirty = useScene.getState().dirtyNodes
        for (const id of sceneRegistry.mounted.keys()) {
          if (!sceneRegistry.byType.ceiling!.has(id)) continue
          const node = useScene.document.get(id as AnyNodeId)
          if (node?.type !== 'ceiling') continue
          if (
            changedIds.has(node.id) ||
            (node.zoneId && changedIds.has(node.zoneId)) ||
            (node.parentId && changedIds.has(node.parentId))
          ) {
            dirty.add(node.id as AnyNodeId)
          }
        }
      }),
    [],
  )

  useFrame(() => {
    const dirtyNodes = useScene.getState().dirtyNodes
    if (dirtyNodes.size === 0) return

    const nodes = liveFrameNodes()
    // Process dirty ceilings
    forEachDirtyMount(dirtyNodeIdsForKind(dirtyNodes, 'ceiling', nodes), (id, object) => {
      const node = nodes[id]
      if (node?.type !== 'ceiling') return

      const mesh = object as THREE.Mesh
      if (mesh.isMesh) {
        // Merge any live drag override so the polygon / height resize
        // arrow rebuilds the mesh at pointer rate — zustand only learns
        // the final value on commit. Mirrors WallSystem / GeometrySystem.
        const effective = getDrawnNode(node as CeilingNode)
        const itemHoles = collectCeilingHoles(effective, nodes)
        const roomShape = updateCeilingGeometry(effective, mesh, itemHoles, nodes)
        clearDirty(id as AnyNodeId)
        bumpLegacyGeometryRevision()
        notifyNodeGeometryRebuilt(id, roomShape)
      }
      // If mesh not found, keep it dirty for next frame
    })
  }, 2)

  return null
}

function disposeIfUnowned(
  candidate: THREE.BufferGeometry | undefined,
  keepA: THREE.BufferGeometry | undefined,
  keepB: THREE.BufferGeometry | undefined,
) {
  if (!candidate || candidate === keepA || candidate === keepB || candidate.userData?.shared) return
  candidate.dispose()
}

const roomInputs = new WeakMap<THREE.Mesh, { node: CeilingNode; dependencies: string }>()

/**
 * Updates the geometry for a single ceiling using the pure plain-buffer recipe.
 */
export function updateCeilingGeometry(
  node: CeilingNode,
  mesh: THREE.Mesh,
  extraHoles: Array<Array<[number, number]>> = [],
  nodes: SceneNodes = liveFrameNodes(),
) {
  const regions = node.polygon.length >= 3 ? ceilingPaintRegions(node, nodes) : []
  const cells = regions.length
    ? computeCeilingSurfaceCells(
        node.polygon,
        [...mergeSurfaceHolePolygons(node.holes || []), ...extraHoles],
        regions,
      )
    : null

  const ornaments = node.polygon.length >= 3 ? ceilingOrnaments(node, nodes) : {}
  const plain = buildPlainCeilingGeometry({
    node,
    deps: { extraHoles, paintRegions: regions, ornaments } as never,
    // i18n-ignore: geometry detail level, not display copy
    detail: 'high',
    depsVersion: 'live',
  })

  const surfacePart = plain.parts.find((part) => part.partId === CEILING_SURFACE_ROLE)
  const nextSurfaceGeo = surfacePart
    ? plainPartToOwnedGeometry(surfacePart)
    : generateCeilingGeometry({ ...node, polygon: [] })

  if (sameGeometryShape(mesh.geometry, nextSurfaceGeo)) {
    nextSurfaceGeo.dispose()
  } else {
    disposeIfUnowned(mesh.geometry, undefined, mesh.userData.__ceilingFullGeometry)
    mesh.geometry = nextSurfaceGeo
  }
  mesh.userData.paintRole = CEILING_SURFACE_ROLE
  mesh.userData.__ceilingGeometryHash = plain.geometryHash

  const regionParts = plain.parts.filter((part) => part.partId !== CEILING_SURFACE_ROLE)
  const regionCells = (cells ?? []).filter((cell) => cell.role !== CEILING_SURFACE_ROLE)
  syncCeilingRegionMeshes(mesh, regionCells, regionParts)
  syncCeilingOrnamentMeshes(mesh, node, ornaments, regionParts)

  // Full un-split geometry for the optional top cap and lazy ceiling-grid overlay, flat at the
  // crown of a vault. When no painted regions partition a flat underside, `mesh.geometry` IS
  // already the full ceiling geometry — zero duplicate BufferGeometry needed.
  const prevFullGeo = mesh.userData.__ceilingFullGeometry as THREE.BufferGeometry | undefined
  let fullGeo: THREE.BufferGeometry
  if (cells || resolveCeilingVault(node)) {
    const candidateFull = generateCeilingGeometry(node, extraHoles)
    if (prevFullGeo && sameGeometryShape(prevFullGeo, candidateFull)) {
      candidateFull.dispose()
      fullGeo = prevFullGeo
    } else {
      disposeIfUnowned(prevFullGeo, mesh.geometry, undefined)
      mesh.userData.__ceilingFullGeometry = candidateFull
      fullGeo = candidateFull
    }
  } else {
    disposeIfUnowned(prevFullGeo, mesh.geometry, undefined)
    delete mesh.userData.__ceilingFullGeometry
    fullGeo = mesh.geometry
  }

  const gridMesh = mesh.getObjectByName('ceiling-grid') as THREE.Mesh | undefined
  if (gridMesh) {
    const oldGridGeo = gridMesh.geometry
    gridMesh.geometry = fullGeo
    disposeIfUnowned(oldGridGeo, mesh.geometry, fullGeo)
  }

  const capMesh = mesh.getObjectByName(CEILING_CAP_MESH) as THREE.Mesh | undefined
  if (capMesh) {
    const oldCapGeo = capMesh.geometry
    capMesh.geometry = fullGeo
    capMesh.position.y = ceilingCapLift(node, nodes)
    disposeIfUnowned(oldCapGeo, mesh.geometry, fullGeo)
  }

  // Position at the ceiling height and reset X/Z so live-drag mesh
  // offsets (set by move tools during the drag) don't leak into the
  // canonical position after the rebuild.
  const liveTransform = useDrawnTransforms.getState().get(node.id)
  mesh.position.x = liveTransform?.position[0] ?? 0
  mesh.position.z = liveTransform?.position[2] ?? 0
  // Slight offset to avoid z-fighting with upper-level slabs.
  mesh.position.y =
    resolveCeilingHeight(node, nodes) - CEILING_DRAW_OFFSET + (liveTransform?.position[1] ?? 0)
  const dependencies = JSON.stringify([
    extraHoles,
    mesh.position.toArray(),
    ceilingCapLift(node, nodes),
  ])
  const previous = roomInputs.get(mesh)
  const roomShape =
    nodeGeometryChanged(node, previous?.node) || previous?.dependencies !== dependencies
  roomInputs.set(mesh, { node, dependencies })
  return roomShape
}

/** One child mesh for the medallion, the frame and the ribs, gone with the ornament they draw. */
function syncCeilingOrnamentMeshes(
  mesh: THREE.Mesh,
  node: CeilingNode,
  ornaments: CeilingOrnaments,
  parts: readonly PlainMeshPart[],
) {
  const resolve = mesh.userData.ceilingOrnamentMaterial as CeilingOrnamentMaterial | undefined
  for (const [name, partId, finish] of [
    [CEILING_MEDALLION_MESH, CEILING_MEDALLION_MESH, ornaments.medallion?.finish],
    [CEILING_FRAME_MESH, CEILING_FRAME_MESH, ornaments.frame?.finish],
    [CEILING_RIBS_MESH, CEILING_RIBS_ROLE, node.slots?.ribs ?? CEILING_RIBS_SLOT_DEFAULT],
  ] as const) {
    let child = mesh.children.find((object) => object.name === name) as THREE.Mesh | undefined
    const part = parts.find((candidate) => candidate.partId === partId)
    if (!part) {
      child?.geometry.dispose()
      child?.removeFromParent()
      continue
    }
    if (!child) {
      child = new THREE.Mesh()
      child.name = name
      child.castShadow = true
      child.receiveShadow = true
      mesh.add(child)
    }
    const geometry = plainPartToOwnedGeometry(part)
    if (sameGeometryShape(child.geometry, geometry)) geometry.dispose()
    else {
      child.geometry.dispose()
      child.geometry = geometry
    }
    child.userData.__fromGeometry = true
    child.userData.ornamentFinish = finish
    if (partId === CEILING_RIBS_ROLE) child.userData.paintRole = CEILING_RIBS_ROLE
    child.material = resolve?.(finish) ?? mesh.material
  }
}

/**
 * One child mesh per region cell, reused by position so a repaint keeps its
 * mesh; surplus meshes go. The material comes from the renderer's resolver.
 */
function syncCeilingRegionMeshes(
  mesh: THREE.Mesh,
  cells: readonly CeilingSurfaceCell[],
  parts: readonly PlainMeshPart[],
): boolean {
  const existing = mesh.children.filter(
    (child): child is THREE.Mesh =>
      (child as THREE.Mesh).isMesh && child.name === CEILING_REGION_MESH,
  )
  const resolve = mesh.userData.ceilingRegionMaterial as CeilingRegionMaterial | undefined
  const partByRole = new Map(parts.map((part) => [part.partId, part]))
  let changed = existing.length !== cells.length

  cells.forEach((cell, index) => {
    let region = existing[index]
    if (!region) {
      region = new THREE.Mesh()
      region.name = CEILING_REGION_MESH
      region.castShadow = true
      region.receiveShadow = true
      mesh.add(region)
      changed = true
    }
    const part = partByRole.get(cell.role)
    const nextGeo = part ? plainPartToOwnedGeometry(part) : flatCeilingGeometry(cell.polygons)
    if (sameGeometryShape(region.geometry, nextGeo)) {
      nextGeo.dispose()
    } else {
      region.geometry.dispose()
      region.geometry = nextGeo
      changed = true
    }
    region.userData.paintRole = cell.role
    region.userData.finish = cell.finish
    region.userData.__fromGeometry = true
    const nextMaterial = resolve?.(cell.finish) ?? (mesh.material as THREE.Material)
    if (region.material !== nextMaterial) {
      region.material = nextMaterial
      changed = true
    }
  })

  for (const surplus of existing.slice(cells.length)) {
    surplus.geometry.dispose()
    surplus.removeFromParent()
    changed = true
  }

  return changed
}
