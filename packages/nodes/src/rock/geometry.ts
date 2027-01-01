import {
  type AnyNodeId,
  buildRock,
  FLAT_GROUND_Y,
  type GeometryContext,
  persistedTerrainFieldOf,
  planRock,
  type RockMesh,
  type RockNode,
  rockSpan,
  terrainFieldOf,
} from '@pascal-app/core'
import { markPureRaycast, SHADOW_ONLY_LAYER } from '@pascal-app/viewer'
import { BufferAttribute, BufferGeometry, Group, LOD, Mesh, MeshStandardMaterial } from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { capturedNodes, siteContextNodes } from '../shared/site-context'
import { computeRockGeologyData, ROCK_BASE_COLORS, rockMaterial } from './geology'

export function buildRockMesh(rock: RockNode, footY: number, topY: number): BufferGeometry {
  const plan = planRock(rock, { footY, topY })
  const mesh = plan.withinBudget ? plan.form.build(plan.input, 'near') : null
  return mesh ? geometryOf(mesh) : new BufferGeometry()
}

function geometryOf(mesh: RockMesh): BufferGeometry {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(mesh.position, 3))
  geometry.setIndex(new BufferAttribute(mesh.index, 1))
  geometry.computeVertexNormals()
  return geometry
}

function groundSpan(rock: RockNode, ctx?: Partial<GeometryContext>, persisted = false) {
  const parent =
    ctx?.parent ??
    (rock.parentId
      ? (ctx?.sceneNodes?.[rock.parentId as AnyNodeId] ??
        ctx?.resolve?.(rock.parentId as AnyNodeId))
      : null)
  const site = parent?.type === 'site' ? parent : null
  const nodes = siteContextNodes(rock, site && !ctx?.parent ? { ...ctx, parent: site } : ctx)
  // Snapshots and exports ignore an unrelated live sculpt stroke.
  const field =
    persisted || capturedNodes(ctx)
      ? persistedTerrainFieldOf(site, nodes)
      : terrainFieldOf(site, nodes)
  return rockSpan(rock, field, site ? FLAT_GROUND_Y : 0)
}

/** `def.geometry` for a rock: the mesh in the Site's frame, on the ground its Site has now. */
export function buildRockGeometry(
  rock: RockNode,
  ctx?: Partial<GeometryContext>,
  _shading?: unknown,
  textures = true,
): Group {
  const group = new Group()
  group.name = 'rock-geometry'
  const span = groundSpan(rock, ctx)
  const { footY, topY } = span
  const built = buildRock(rock, span)
  if (!(built.near && built.far)) return group
  const geology = computeRockGeologyData(rock, span)
  const { cx, cz } = geology
  const cy = (footY + topY) / 2
  const lod = new LOD()
  lod.name = 'rock-lod'
  lod.position.set(cx, cy, cz)
  const xs = rock.polygon.map(([x]) => x)
  const zs = rock.polygon.map(([, z]) => z)
  const distance = Math.max(
    12,
    6 * Math.max(rock.height, Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs)),
  )
  let farShadowSource: Mesh | null = null
  for (const level of ['near', 'far'] as const) {
    const geometry = geometryOf(built[level]!)
    const material = textures
      ? rockMaterial(
          rock,
          span,
          level,
          ctx?.frameNodes && !capturedNodes(ctx) ? geometry : undefined,
        )
      : new MeshStandardNodeMaterial({ color: ROCK_BASE_COLORS[rock.rockType], roughness: 0.9 })
    const mesh = new Mesh(geometry, material)
    mesh.name = `rock-body-${level}`
    mesh.userData.rockGeology = geology
    // Core vertices remain in Site space for sections, material coordinates and export.
    // Compensate the centered LOD's placement instead of translating/rounding the buffers.
    mesh.position.set(-cx, -cy, -cz)
    // Display meshes stay out of shadow passes so per-pass THREE.LOD switching cannot
    // flip shadow caster visibility; one static sibling on SHADOW_ONLY_LAYER owns shadows.
    mesh.castShadow = false
    mesh.receiveShadow = true
    mesh.visible = level === 'near'
    lod.addLevel(mesh, level === 'near' ? 0 : distance, 0.12)
    if (level === 'far') farShadowSource = mesh
  }
  lod.raycast = markPureRaycast((raycaster, intersects) => {
    // Use the renderer's visible level, including camera zoom and hysteresis.
    // Keep its ordinary/BVH raycast; block recursion into the inactive mesh.
    const visible = lod.levels.find(({ object }) => object.visible)?.object
    visible?.raycast(raycaster, intersects)
    return false
  })
  // Three r187's common StandardDrawingPipeline updates isLOD on WebGPU AND WebGL2.
  // Geometries and uncached materials belong to this tree and its existing disposal path.
  group.add(lod)
  if (farShadowSource) {
    // Far vertices are already in Site space, so the sibling sits at the group's origin.
    const shadowMesh = new Mesh(farShadowSource.geometry, farShadowSource.material)
    shadowMesh.name = 'rock-shadow'
    shadowMesh.castShadow = true
    shadowMesh.receiveShadow = false
    shadowMesh.layers.set(SHADOW_ONLY_LAYER)
    shadowMesh.raycast = () => {}
    shadowMesh.static = true
    shadowMesh.userData = { pascalExport: 'strip', rockGeology: geology }
    group.add(shadowMesh)
  }
  return group
}

/**
 * Portable export takes ONE near mesh, never a cloned LOD pair. Procedural per-pixel
 * geology is not a texture bake: export deliberately keeps the type's base stone colour.
 */
export function buildRockBakeGeometry(rock: RockNode, ctx: GeometryContext): Group {
  const { footY, topY } = groundSpan(rock, ctx, true)
  const group = new Group()
  group.name = 'rock-geometry'
  const material = new MeshStandardMaterial({
    color: ROCK_BASE_COLORS[rock.rockType],
    roughness: rock.rockType === 'river' ? 0.56 : 0.9,
    metalness: 0,
  })
  const mesh = new Mesh(buildRockMesh(rock, footY, topY), material)
  mesh.name = 'rock-body'
  mesh.castShadow = true
  mesh.receiveShadow = true
  group.add(mesh)
  return group
}
