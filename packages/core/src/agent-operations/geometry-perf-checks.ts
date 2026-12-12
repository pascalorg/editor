import { isScriptedNode, type ScriptedNode } from '../lib/geometry-script-node'
import type { AnyNode, ItemNode } from '../schema'
import { queryNodes } from './scene-queries'
import type { SceneNodes } from './types'
import { registerSceneCheck, registerSceneReport } from './verify-scene'

export const GEOMETRY_PERF_CHECK_CODES = [
  'script_excessive_meshes',
  'script_excessive_emissives',
  'script_excessive_transparents',
  'script_duplicate_unshared',
  'script_repeated_heavy_asset',
  'scene_geometry_budget_heavy',
  'scene_excessive_water_reflectors',
  'scene_excessive_shadow_lights',
  'procedural_geometry_budget_heavy',
] as const

export type GeometryPerfIssue = {
  type: (typeof GEOMETRY_PERF_CHECK_CODES)[number]
  severity: 'warning' | 'info'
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

function visible(nodes: SceneNodes, node: AnyNode, siteIds: ReadonlySet<string>) {
  const seen = new Set<string>()
  for (
    let at: AnyNode | undefined = node;
    at && !seen.has(at.id);
    at = at.parentId ? nodes[at.parentId] : undefined
  ) {
    if (at.visible === false && !siteIds.has(at.id)) return false
    seen.add(at.id)
  }
  return true
}

const isWaterSlot = (slot: string) => slot === 'water' || slot === 'slot_water'

function inventory(nodes: SceneNodes) {
  const siteIds = new Set(queryNodes(nodes, { type: 'site' }).map((n) => n.id))
  const scripts = new Map<string, ScriptedNode[]>()
  const artifacts = new Map<string, AssetCost>()
  const animatedIds: string[] = []
  const waterIds: string[] = []
  const shadowLightIds: string[] = []
  let shadowLightCount = 0
  let visibleItems = 0
  let scriptedItems = 0
  let scriptedTriangles = 0
  let reportedMeshes = 0
  let emissiveMeshes = 0
  let transparentMeshes = 0
  let stairSegments = 0
  let proceduralItems = 0
  let proceduralShapes = 0
  const heavyProcedurals: { nodeId: string; name: string; shapes: number }[] = []

  for (const node of queryNodes(nodes, { type: 'stair-segment' })) {
    if (visible(nodes, node, siteIds)) stairSegments++
  }

  for (const node of queryNodes(nodes, { type: 'procedural-item' }).sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    if (!visible(nodes, node, siteIds)) continue
    proceduralItems++
    const parts = Array.isArray((node as any).recipe?.parts) ? (node as any).recipe.parts : []
    let shapes = 0
    for (const part of parts) {
      const count = typeof part?.count === 'number' && part.count > 0 ? part.count : 1
      const partShapes = Array.isArray(part?.shapes) ? part.shapes.length : 0
      shapes += partShapes * count
    }
    proceduralShapes += shapes
    if (shapes >= 80) {
      heavyProcedurals.push({ nodeId: node.id, name: node.name || node.id, shapes })
    }
  }

  for (const node of queryNodes<ItemNode>(nodes, { type: 'item' }).sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    if (!visible(nodes, node, siteIds)) continue
    const id = node.id
    visibleItems++
    const manifest = node.source?.manifest
    if (
      manifest?.slots?.some((slot) => isWaterSlot(slot.id)) ||
      (node.slots && Object.keys(node.slots).some(isWaterSlot))
    ) {
      const bounds = manifest?.bounds
      const width = bounds ? bounds.max[0] - bounds.min[0] : (node.asset?.dimensions?.[0] ?? 0)
      const depth = bounds ? bounds.max[2] - bounds.min[2] : (node.asset?.dimensions?.[2] ?? 0)
      if (Math.abs(width * (node.scale?.[0] ?? 1) * depth * (node.scale?.[2] ?? 1)) >= 1)
        waterIds.push(id)
    }
    if (node.asset?.interactive?.effects?.some((effect) => effect.kind === 'animation'))
      animatedIds.push(id)
    if (isScriptedNode(node) && node.source.kind === 'script' && node.source.manifest) {
      const count =
        node.source.manifest.lights?.filter((light) => light.shadows === true).length ?? 0
      if (count > 0) {
        shadowLightCount += count
        shadowLightIds.push(id)
      }
    }
  }

  const scriptedCandidates = queryNodes(nodes, {
    type: ['item', 'window', 'door', 'column', 'stair-segment'],
  })
  for (const node of scriptedCandidates.sort((a, b) => a.id.localeCompare(b.id))) {
    if (!visible(nodes, node, siteIds)) continue
    if (!isScriptedNode(node) || node.source.kind !== 'script' || !node.source.manifest) continue
    const id = node.id
    const { script, artifact, manifest } = node.source
    const triangles = manifest.triangles ?? 0
    const meshes = manifest.stats?.meshes ?? 0
    scriptedItems++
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
  return {
    scripts,
    animatedIds,
    waterIds,
    shadowLightCount,
    shadowLightIds,
    topProcedurals,
    budget: {
      visibleItems,
      scriptedItems,
      uniqueScripts: scripts.size,
      uniqueArtifacts: artifacts.size,
      scriptedTriangles,
      reportedMeshes,
      emissiveMeshes,
      transparentMeshes,
      animatedItems: animatedIds.length,
      stairSegments,
      proceduralItems,
      proceduralShapes,
      topAssets,
    },
  }
}

export function geometryPerformanceBudget(nodes: SceneNodes) {
  return inventory(nodes).budget
}

export function geometryPerfCheckIssues(nodes: SceneNodes): GeometryPerfIssue[] {
  const {
    scripts,
    budget,
    animatedIds,
    waterIds,
    shadowLightCount,
    shadowLightIds,
    topProcedurals,
  } = inventory(nodes)
  const issues: GeometryPerfIssue[] = []
  const heavyByArtifact = new Map<string, ScriptedNode[]>()
  for (const group of scripts.values()) {
    const artifacts = new Set<string>()
    for (const node of group) {
      const { artifact, manifest } = node.source
      const { stats } = manifest
      const label = node.name || node.id
      const parts = manifest.parts?.length ?? 0
      if (stats ? stats.meshes > 32 : parts > 24) {
        issues.push({
          type: 'script_excessive_meshes',
          severity: 'warning',
          nodeIds: [node.id],
          message: `${label} has ${stats ? `${stats.meshes} meshes` : `${parts} parts (mesh count unavailable)`}. Consolidate static geometry by material slot and share materials outside loops.`,
        })
      }
      if (stats && stats.emissiveMeshes > 12) {
        issues.push({
          type: 'script_excessive_emissives',
          severity: 'warning',
          nodeIds: [node.id],
          message: `${label} has ${stats.emissiveMeshes} emissive meshes. Share one emissive material and merge decorative glow primitives, keeping separate meshes for independently dimmable lamps.`,
        })
      }
      if (stats && stats.transparentMeshes > 16) {
        issues.push({
          type: 'script_excessive_transparents',
          severity: 'info',
          nodeIds: [node.id],
          message: `${label} has ${stats.transparentMeshes} transparent meshes. Glass and transparent meshes cannot join opaque scene batches.`,
        })
      }
      if (artifact) artifacts.add(artifact)
      if (artifact && manifest.triangles >= 5000) {
        const copies = heavyByArtifact.get(artifact) ?? []
        copies.push(node)
        heavyByArtifact.set(artifact, copies)
      }
    }
    if (group.length >= 4 && artifacts.size >= 3) {
      issues.push({
        type: 'script_duplicate_unshared',
        severity: 'warning',
        nodeIds: group.map((n) => n.id),
        message: `${group.length} instances of ${group[0]!.name || group[0]!.id}'s script use ${artifacts.size} different artifacts. Use duplicate_node to share the artifact where the geometry is identical.`,
      })
    }
  }
  for (const heavy of heavyByArtifact.values()) {
    const triangles = heavy.reduce((sum, n) => sum + n.source.manifest.triangles, 0)
    if (heavy.length < 4 || triangles < 50_000) continue
    issues.push({
      type: 'script_repeated_heavy_asset',
      severity: 'info',
      nodeIds: heavy.map((n) => n.id),
      message: `${heavy.length} copies of ${heavy[0]!.name || heavy[0]!.id} already share one artifact and contribute ${triangles} triangles. Reduce segment counts on this repeated asset.`,
    })
  }
  if (
    budget.scriptedTriangles > 300_000 ||
    budget.reportedMeshes > 300 ||
    budget.animatedItems > 12
  ) {
    const assets = budget.topAssets.map(
      (a) => `${a.name} ×${a.instances} (${a.triangles} triangles, ${a.meshes} reported meshes)`,
    )
    if (budget.animatedItems > 12)
      assets.push(`animated items include ${animatedIds.slice(0, 5).join(', ')}`)
    issues.push({
      type: 'scene_geometry_budget_heavy',
      severity: 'info',
      nodeIds: [...new Set([...budget.topAssets.map((a) => a.nodeId), ...animatedIds.slice(0, 5)])],
      message: `Scene geometry totals ${budget.scriptedTriangles} scripted triangles, ${budget.reportedMeshes} reported meshes and ${budget.animatedItems} animation-effect items. Top contributors: ${assets.join('; ')}.`,
    })
  }
  if (waterIds.length > 2) {
    issues.push({
      type: 'scene_excessive_water_reflectors',
      severity: 'warning',
      nodeIds: waterIds,
      message: `${waterIds.length} visible items have large water surfaces. Each active planar reflector adds a full mirrored scene pass. Consolidate coplanar water surfaces.`,
    })
  }
  if (shadowLightCount > 8) {
    issues.push({
      type: 'scene_excessive_shadow_lights',
      severity: 'warning',
      nodeIds: shadowLightIds,
      message: `${shadowLightCount} visible scripted lights request shadows. Reserve castShadow = true for hero lights.`,
    })
  }
  if (budget.proceduralShapes >= 1000 || topProcedurals.length > 0) {
    const heavyList = topProcedurals.map((p) => `${p.name} (${p.shapes} shapes)`).join('; ')
    issues.push({
      type: 'procedural_geometry_budget_heavy',
      severity: 'info',
      nodeIds: topProcedurals.map((p) => p.nodeId),
      message: `Scene contains ${budget.proceduralItems} visible procedural recipe items totaling ${budget.proceduralShapes} primitives${heavyList ? ` (heaviest: ${heavyList})` : ''}. Prefer textured catalog/scripted hero assets for foreground centerpiece props.`,
    })
  }
  return issues
}

registerSceneCheck({ name: 'geometry performance checks', order: 78, run: geometryPerfCheckIssues })
registerSceneReport({
  name: 'geometry performance budget',
  run: (nodes) => ({ geometryBudget: geometryPerformanceBudget(nodes) }),
})
