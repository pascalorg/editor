import type { AnyNode, AnyNodeId, GeometryContext, TerrainBreakNode } from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { resolveMaterialRef } from '@pascal-app/viewer'
import { BufferAttribute, BufferGeometry, Group, Mesh } from 'three'
import { resolveTerrainGeometryDependenciesForNodes } from '../site/terrain-plain-geometry'
import { resolveRockColorHex } from '../site/terrain-slope-material'
import { terrainBreakMaterial } from './material'
import { buildPlainTerrainBreakGeometry } from './plain-geometry'

function nodesAround(edge: TerrainBreakNode, ctx?: GeometryContext): Record<string, AnyNode> {
  if (ctx?.sceneNodes) return ctx.sceneNodes
  const site = ctx?.parent?.type === 'site' ? ctx.parent : null
  const children = (site?.children ?? []).flatMap((id) => ctx?.resolve(id as AnyNodeId) ?? [])
  return Object.fromEntries(
    [...(site ? [site] : []), ...children, edge].map((node) => [node.id, node]),
  )
}

export function buildTerrainBreakGeometry(edge: TerrainBreakNode, ctx?: GeometryContext): Group {
  const group = new Group()
  const { parts } = buildPlainTerrainBreakGeometry({
    node: edge,
    deps: resolveTerrainGeometryDependenciesForNodes(
      edge,
      nodesAround(edge, ctx),
    ) as unknown as JsonValue,
    detail: 'high',
    depsVersion: 'bake',
  })
  if (!parts.length) return group
  const site = ctx?.parent?.type === 'site' ? ctx.parent : null
  const faceRef = edge.slots?.face
  const material = terrainBreakMaterial(edge.kind, {
    rockColorHex: resolveRockColorHex(faceRef ?? site?.slots?.rock, ctx?.materials),
    faceMaterial: faceRef ? resolveMaterialRef(faceRef, ctx?.materials, 'rendered') : null,
  })
  for (const part of parts) {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(part.positions, 3))
    geometry.setAttribute('normal', new BufferAttribute(part.normals, 3))
    geometry.setAttribute('uv', new BufferAttribute(part.uvs!, 2))
    geometry.setIndex(new BufferAttribute(part.indices!, 1))
    const mesh = new Mesh(geometry, material)
    mesh.name = part.name!
    mesh.castShadow = true
    mesh.receiveShadow = true
    group.add(mesh)
  }
  return group
}
