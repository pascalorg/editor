import {
  type AnyNodeId,
  CEILING_DRAW_OFFSET,
  CEILING_SURFACE_ROLE,
  type CeilingNode,
  type CeilingSurfaceCell,
  ceilingCapLift,
  ceilingPaintRegions,
  computeCeilingSurfaceCells,
  getEffectiveCutterNode,
  getEffectiveNode,
  hostedCutterHoles,
  isScriptedNode,
  nodeGeometryChanged,
  nodeRegistry,
  resolveCeilingHeight,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { sameGeometryShape } from '../../lib/geometry-shape-hash'
import { notifyNodeGeometryRebuilt } from '../geometry/geometry-rebuild-notifications'
import { mergeSurfaceHolePolygons } from '../surface-hole-geometry'
import {
  buildPlainCeilingGeometry,
  CEILING_CAP_MESH,
  CEILING_REGION_MESH,
  flatCeilingGeometry,
  generateCeilingGeometry,
  plainPartToOwnedGeometry,
} from './ceiling-recipe'

export { CEILING_CAP_MESH, CEILING_REGION_MESH, generateCeilingGeometry }

/**
 * The material a ceiling draws a region finish with. The ceiling's renderer
 * owns materials (theme, textures, scene materials) and leaves this on the
 * registered mesh; the system builds geometry and asks it.
 */
export type CeilingRegionMaterial = (finish: CeilingSurfaceCell['finish']) => THREE.Material

type SceneNodes = ReturnType<typeof useScene.getState>['nodes']

// ============================================================================
// CEILING SYSTEM
// ============================================================================

export const CeilingSystem = () => {
  const clearDirty = useScene((state) => state.clearDirty)
  const liveOverrides = useLiveNodeOverrides((s) => s.overrides)
  const prevLiveOverridesRef = useRef(liveOverrides)

  // Live override on a ceiling or its linked zone marks the ceiling dirty on
  // both set and clear so drags/resizes update without zustand scene writes.
  useEffect(() => {
    const prev = prevLiveOverridesRef.current
    prevLiveOverridesRef.current = liveOverrides
    if (prev === liveOverrides) return
    const changedIds = new Set<string>()
    for (const [id, value] of liveOverrides) {
      if (prev.get(id) !== value) changedIds.add(id)
    }
    for (const id of prev.keys()) {
      if (!liveOverrides.has(id)) changedIds.add(id)
    }
    if (changedIds.size === 0) return
    const nodes = useScene.document.view().nodes
    const dirty = useScene.getState().dirtyNodes
    for (const node of Object.values(nodes)) {
      if (node?.type !== 'ceiling') continue
      if (
        changedIds.has(node.id) ||
        (node.zoneId && changedIds.has(node.zoneId)) ||
        (node.parentId && changedIds.has(node.parentId))
      ) {
        dirty.add(node.id as AnyNodeId)
      }
    }
  }, [liveOverrides])

  useFrame(() => {
    const dirtyNodes = useScene.getState().dirtyNodes
    if (dirtyNodes.size === 0) return

    const nodes = useScene.document.view().nodes
    // Process dirty ceilings
    dirtyNodes.forEach((id) => {
      const node = nodes[id]
      if (node?.type !== 'ceiling') return

      const mesh = sceneRegistry.nodes.get(id) as THREE.Mesh
      if (mesh) {
        // Merge any live drag override so the polygon / height resize
        // arrow rebuilds the mesh at pointer rate — zustand only learns
        // the final value on commit. Mirrors WallSystem / GeometrySystem.
        const effective = getEffectiveNode(node as CeilingNode)
        const itemHoles = collectCeilingHoles(effective, nodes)
        const roomShape = updateCeilingGeometry(effective, mesh, itemHoles, nodes)
        clearDirty(id as AnyNodeId)
        notifyNodeGeometryRebuilt(id, roomShape)
      }
      // If mesh not found, keep it dirty for next frame
    })
  }, 2)

  return null
}

/**
 * Collects ceiling-hole polygons from child nodes that declare the `ceilingCut`
 * capability. Each child's `buildCeilingHole` returns a rotated-rectangle
 * footprint in ceiling-local [x, z] space (or `null` to opt out), which is
 * merged as an extra hole before triangulation.
 *
 * The viewer never branches on `child.type` — the dispatch goes through
 * `nodeRegistry`, so any future kind (a heat lamp, a skylight panel, …) can
 * participate just by declaring `capabilities.ceilingCut` on its definition.
 */
function collectCeilingHoles(
  ceiling: CeilingNode,
  nodes: SceneNodes,
): Array<Array<[number, number]>> {
  // Only the ceiling's own children can bind to it.
  const hosted: SceneNodes = { [ceiling.id]: ceiling }
  for (const childId of ceiling.children ?? []) {
    const child = nodes[childId as AnyNodeId]
    if (child) hosted[child.id] = getEffectiveCutterNode(child)
  }
  const holes = hostedCutterHoles(ceiling, hosted)

  for (const childId of ceiling.children ?? []) {
    const child = nodes[childId as AnyNodeId]
    if (!child) continue
    if (isScriptedNode(child) && child.source.manifest.cutters?.length) continue
    const def = nodeRegistry.get(child.type)
    const hole = def?.capabilities?.ceilingCut?.buildCeilingHole(child)
    if (hole) holes.push(hole)
  }
  for (const [, def] of nodeRegistry.entries())
    holes.push(...(def.capabilities?.ceilingCut?.holesFor?.(ceiling) ?? []))

  return holes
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
  nodes: SceneNodes = useScene.document.view().nodes,
) {
  const regions = node.polygon.length >= 3 ? ceilingPaintRegions(node, nodes) : []
  const cells = regions.length
    ? computeCeilingSurfaceCells(
        node.polygon,
        [...mergeSurfaceHolePolygons(node.holes || []), ...extraHoles],
        regions,
      )
    : null

  const plain = buildPlainCeilingGeometry({
    node,
    deps: { extraHoles, paintRegions: regions } as never,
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

  // Full un-split geometry for the optional top cap and lazy ceiling-grid overlay.
  // When no painted regions partition the underside, `mesh.geometry` IS already
  // the full ceiling geometry — zero duplicate BufferGeometry needed.
  const prevFullGeo = mesh.userData.__ceilingFullGeometry as THREE.BufferGeometry | undefined
  let fullGeo: THREE.BufferGeometry
  if (cells) {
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
  const liveTransform = useLiveTransforms.getState().get(node.id)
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

/**
 * One child mesh per region cell, reused by position so a repaint keeps its
 * mesh; surplus meshes go. The material comes from the renderer's resolver.
 */
function syncCeilingRegionMeshes(
  mesh: THREE.Mesh,
  cells: readonly CeilingSurfaceCell[],
  parts: readonly import('@pascal-app/core/geometry').PlainMeshPart[],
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
