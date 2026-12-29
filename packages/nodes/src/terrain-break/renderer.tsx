'use client'

import {
  type AnyNodeId,
  boxCrossesTerrainBreak,
  type Ring,
  type SiteNode,
  TERRAIN_CONTINUATION_DISTANCE,
  TERRAIN_TILE_SIZE,
  type TerrainBreakNode,
  type TerrainField,
  type TerrainTileNode,
  terrainBaseIdentityOf,
  terrainPreviewField,
  useLiveTerrain,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import { resolveMaterialRef, useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useFrame } from '@react-three/fiber'
import { useEffect, useMemo, useRef, useState } from 'react'
import { type BufferAttribute, type BufferGeometry, Group } from 'three'
import { setSolidGroundMask } from '../site/ground-hole'
import type { TerrainMeshBuffers } from '../site/terrain-geometry'
import { parseContinuationPatchCoords } from '../site/terrain-ground'
import { type TerrainGroundPresentation, useTerrainGround } from '../site/terrain-ground-mesh'
import { resolveRockColorHex } from '../site/terrain-slope-material'
import { terrainBufferGeometry } from '../site/terrain-tile-cluster-set'
import { breakGeometryKey, identityKey, tileRimDependencies } from '../terrain-tile/mesh-inputs'
import { buildTerrainBreakMesh, terrainBreakSources, updateTerrainBreakMesh } from './geometry'
import { terrainBreakMaterial } from './material'

// Match TerrainGroundPatchSurface (+1 tile beyond 64 m) so continuation normals stay exact.
const CONTINUATION_DEPENDENCY_RADIUS =
  Math.ceil(TERRAIN_CONTINUATION_DISTANCE / TERRAIN_TILE_SIZE) + 1

type SourceEntry = ReturnType<typeof terrainBreakSources>[number]

type Target = {
  key: string
  buffers: TerrainMeshBuffers
  geometry: BufferGeometry
  grid: TerrainField
  holes: Ring[]
}

function refreshTarget(target: Target, node: TerrainBreakNode, field: TerrainField, polygon: Ring) {
  updateTerrainBreakMesh(target.buffers, field)
  const positions = target.buffers.positions
  let crossing = false
  for (let i = 0; i < positions.length; i += 12) {
    const a = (positions[i + 1] ?? 0) - (positions[i + 7] ?? 0)
    const b = (positions[i + 4] ?? 0) - (positions[i + 10] ?? 0)
    if (a * b < -1e-8) crossing = true
  }
  if (crossing) {
    target.buffers = buildTerrainBreakMesh(node, field, [target.grid], target.holes, polygon)
    const replacement = terrainBufferGeometry(target.buffers)
    target.geometry.dispose()
    for (const name of ['position', 'normal', 'uv'])
      target.geometry.setAttribute(name, replacement.getAttribute(name))
    target.geometry.setIndex(replacement.index)
    replacement.dispose()
  }
  for (const name of ['position', 'normal']) {
    const attribute = target.geometry.getAttribute(name) as BufferAttribute
    attribute.needsUpdate = true
  }
  if (target.geometry.index) target.geometry.index.needsUpdate = true
  target.geometry.computeBoundingSphere()
}

function useLiveBreakTarget(
  node: TerrainBreakNode,
  ground: TerrainGroundPresentation,
  polygon: Ring,
  target: Target | null,
) {
  const lastTargetRef = useRef<Target | null>(null)
  const wasLiveRef = useRef(false)
  useEffect(() => {
    if (!target) {
      lastTargetRef.current = null
      wasLiveRef.current = false
      return
    }
    const sync = () => {
      const live = useLiveTerrain.getState().fieldOf(ground.siteId)
      if (!live && !wasLiveRef.current) return
      wasLiveRef.current = Boolean(live)
      const field = live ? terrainPreviewField(live, ground.field) : ground.field
      refreshTarget(target, node, field, polygon)
    }
    const liveNow = useLiveTerrain.getState().fieldOf(ground.siteId)
    if (liveNow) {
      sync()
    } else if (lastTargetRef.current === target && wasLiveRef.current) {
      wasLiveRef.current = false
      refreshTarget(target, node, ground.field, polygon)
    } else {
      wasLiveRef.current = false
    }
    lastTargetRef.current = target
    return useLiveTerrain.subscribe(sync)
  }, [node, ground.siteId, ground.field, polygon, target])
}

function holesKey(holes: readonly Ring[]): string {
  if (holes.length === 0) return ''
  return holes.map((ring) => ring.map(([x, z]) => `${x},${z}`).join(';')).join('|')
}

function TerrainBreakSourceMesh({
  node,
  source,
  sourceTile,
  ground,
  polygon,
  material,
}: {
  node: TerrainBreakNode
  source: SourceEntry
  sourceTile: TerrainTileNode | undefined
  ground: TerrainGroundPresentation
  polygon: Ring
  material: ReturnType<typeof terrainBreakMaterial>
}) {
  const nodeRef = useRef(node)
  nodeRef.current = node
  const sourceRef = useRef(source)
  sourceRef.current = source
  const fieldRef = useRef(ground.field)
  fieldRef.current = ground.field
  const polygonRef = useRef(polygon)
  polygonRef.current = polygon
  const groundHolesRef = useRef(ground.holes)
  groundHolesRef.current = ground.holes

  const coords = sourceTile ? null : parseContinuationPatchCoords(source.key)
  const patchHoles = holesKey(source.holes)
  const depKey = (() => {
    if (sourceTile) {
      const tileDeps = tileRimDependencies(sourceTile, ground.tiles, ground.field.spacing)
      return `tile:${identityKey([
        sourceTile,
        ...tileDeps,
        terrainBaseIdentityOf(ground.field),
        ground.field.readStoredHeightAt ? ground.field : undefined,
      ])}|${ground.field.spacing}|${ground.field.contextHeight ?? ''}|${breakGeometryKey(ground.field)}|${patchHoles}`
    }
    if (coords) {
      const gridShape = `${source.grid.origin[0]},${source.grid.origin[1]},${source.grid.cols},${source.grid.rows},${source.grid.spacing}`
      return `cont:${source.key}:${gridShape}:${identityKey([
        ...ground.tiles.filter(
          (tile) =>
            Math.abs(tile.ix - coords[0]) <= CONTINUATION_DEPENDENCY_RADIUS &&
            Math.abs(tile.iz - coords[1]) <= CONTINUATION_DEPENDENCY_RADIUS,
        ),
        terrainBaseIdentityOf(ground.field),
        ground.field.readStoredHeightAt ? ground.field : undefined,
      ])}|${ground.field.spacing}|${ground.field.contextHeight ?? ''}|${breakGeometryKey(ground.field)}|${patchHoles}`
    }
    return `base:${source.key}:${identityKey([source.grid, ground.field])}|${patchHoles}`
  })()

  // biome-ignore lint/correctness/useExhaustiveDependencies: depKey captures all contributing tiles, base field, spacing, context, and break dependencies for this source.
  const target = useMemo<Target | null>(() => {
    const currentSource = sourceRef.current
    const combinedHoles = [...groundHolesRef.current, ...currentSource.holes]
    const buffers = buildTerrainBreakMesh(
      nodeRef.current,
      fieldRef.current,
      [currentSource.grid],
      combinedHoles,
      polygonRef.current,
    )
    if (!buffers.indices.length) return null
    return {
      key: currentSource.key,
      buffers,
      geometry: terrainBufferGeometry(buffers),
      grid: currentSource.grid,
      holes: combinedHoles,
    }
  }, [node, depKey, ground.holes, polygon])

  useEffect(
    () => () => {
      target?.geometry.dispose()
    },
    [target],
  )
  useLiveBreakTarget(node, ground, polygon, target)
  if (!target) return null
  return <mesh castShadow geometry={target.geometry} material={material} receiveShadow />
}

function sameSideValue(left: TerrainBreakNode['left'], right: TerrainBreakNode['left']): boolean {
  if (left === right) return true
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  )
}

function sameBreakMeshInputs(left: TerrainBreakNode, right: TerrainBreakNode): boolean {
  if (left === right) return true
  return (
    left.id === right.id &&
    left.batterDeg === right.batterDeg &&
    sameSideValue(left.left, right.left) &&
    sameSideValue(left.right, right.right) &&
    left.line.length === right.line.length &&
    left.line.every((point, index) => {
      const other = right.line[index]
      return other !== undefined && point[0] === other[0] && point[1] === other[1]
    })
  )
}

function sameSiteTerrainLayout(left: SiteNode | null, right: SiteNode | null): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.id === right.id && left.terrain === right.terrain && left.polygon === right.polygon
}

export default function TerrainBreakRenderer({ node }: { node: TerrainBreakNode }) {
  const root = useMemo(() => new Group(), [])
  const ref = useRef(root)
  useRegistry(node.id, 'terrain-break', ref)
  const handlers = useNodeEvents(node, 'terrain-break')
  const ground = useTerrainGround()
  const parent = useScene((state) =>
    node.parentId ? state.nodes[node.parentId as AnyNodeId] : undefined,
  )
  const geomNodeRef = useRef(node)
  if (!sameBreakMeshInputs(geomNodeRef.current, node)) geomNodeRef.current = node
  const geomNode = geomNodeRef.current
  const siteParent = parent?.type === 'site' ? parent : null
  const siteLayoutRef = useRef<SiteNode | null>(siteParent)
  if (!sameSiteTerrainLayout(siteLayoutRef.current, siteParent)) siteLayoutRef.current = siteParent
  const siteLayout = siteLayoutRef.current
  const tileById = useMemo(
    () =>
      new Map<string, TerrainTileNode>(ground ? ground.tiles.map((tile) => [tile.id, tile]) : []),
    [ground?.tiles],
  )
  const polygon = useMemo<Ring>(
    () => (ground ? ground.polygon.map(([x, z]) => [x, z]) : []),
    [ground?.polygon],
  )
  const sources = useMemo(() => {
    if (!siteLayout || !ground) return []
    const nodes = Object.fromEntries(
      [siteLayout, ...ground.tiles].map((entry) => [entry.id, entry]),
    )
    return terrainBreakSources(siteLayout, nodes).filter(({ grid }) => {
      const x0 = grid.origin[0]
      const z0 = grid.origin[1]
      const x1 = x0 + Math.max(0, grid.cols - 1) * grid.spacing
      const z1 = z0 + Math.max(0, grid.rows - 1) * grid.spacing
      return boxCrossesTerrainBreak(geomNode, x0 - 1e-3, z0 - 1e-3, x1 + 1e-3, z1 + 1e-3)
    })
  }, [geomNode, siteLayout, ground?.tiles])
  const sceneMaterials = useScene((state) => state.materials)
  const solid = useViewer((state) => state.shading === 'solid')
  const faceSlotRef = node.slots?.face
  const siteRockSlotRef = parent?.type === 'site' ? parent.slots?.rock : undefined
  const faceMaterial = useMemo(
    () =>
      faceSlotRef
        ? resolveMaterialRef(faceSlotRef, sceneMaterials, solid ? 'solid' : 'rendered')
        : null,
    [faceSlotRef, sceneMaterials, solid],
  )
  const [faceVersion, setFaceVersion] = useState(faceMaterial?.version)
  useFrame(() => {
    if (faceMaterial?.version !== faceVersion) setFaceVersion(faceMaterial?.version)
  })
  const rockColorHex = useMemo(() => {
    const resolvedColor =
      faceMaterial &&
      'color' in faceMaterial &&
      typeof (faceMaterial as { color?: { getHexString?: () => string } }).color?.getHexString ===
        'function'
        ? `#${(faceMaterial as { color: { getHexString: () => string } }).color.getHexString()}`
        : undefined
    return resolveRockColorHex(faceSlotRef ?? siteRockSlotRef, sceneMaterials, resolvedColor)
  }, [faceSlotRef, siteRockSlotRef, sceneMaterials, faceMaterial])
  // The hole's mask is in the material from the moment the scene has a level below grade, once.
  const hasBasement = useViewer((state) => state.hasLevelBelowGrade)
  // A break's face is the ground's own: with the earth implied under the ground it goes with it.
  const impliedBelow = useViewer((state) => state.undergroundLook.ground === 'implied')
  const material = useMemo(() => {
    const result = terrainBreakMaterial(node.kind, { rockColorHex, faceMaterial })
    setSolidGroundMask(result, hasBasement, impliedBelow)
    return result
  }, [node.kind, hasBasement, impliedBelow, rockColorHex, faceMaterial, faceVersion])
  useEffect(() => () => material.dispose(), [material])
  return (
    <primitive object={root} ref={ref} visible={node.visible !== false} {...handlers}>
      {ground &&
        sources.map((source) => (
          <TerrainBreakSourceMesh
            ground={ground}
            key={source.key}
            material={material}
            node={geomNode}
            polygon={polygon}
            source={source}
            sourceTile={tileById.get(source.key)}
          />
        ))}
    </primitive>
  )
}
