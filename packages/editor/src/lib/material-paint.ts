'use client'
import {
  type AnyNode,
  type AnyNodeId,
  getCatalogMaterialById,
  getEffectiveRoofSurfaceMaterial,
  getEffectiveSegmentSurfaceMaterial,
  getLibraryMaterialIdFromRef,
  getMaterialSwatch,
  isNativeRoofSegment,
  type MaterialSchema,
  type MaterialSwatch,
  type MaterialTarget,
  nodeRegistry,
  type RoofNode,
  type RoofSegmentNode,
  type RoofSegmentSurfaceMaterialRole,
  type RoofSurfaceMaterialRole,
  type SceneMaterial,
  type SceneMaterialId,
} from '@pascal-app/core'

export type PaintableMaterialTarget =
  | Extract<
      MaterialTarget,
      | 'wall'
      | 'roof'
      | 'stair'
      | 'fence'
      | 'column'
      | 'slab'
      | 'ceiling'
      | 'shelf'
      | 'cabinet'
      | 'chimney'
      | 'dormer'
      | 'roof-vent'
      | 'cupola'
      | 'gutter'
      | 'downspout'
    >
  | 'item'

export type SingleSurfaceMaterialRole = 'surface'

export type ActivePaintMaterial = {
  material?: MaterialSchema
  materialPreset?: string
  sourceTarget: PaintableMaterialTarget
}

export function hasActivePaintMaterial(
  material: ActivePaintMaterial | null | undefined,
): material is ActivePaintMaterial {
  return Boolean(
    material && (material.material !== undefined || material.materialPreset !== undefined),
  )
}

function getCatalogEntryForActivePaintMaterial(material: ActivePaintMaterial | null | undefined) {
  const catalogId =
    getLibraryMaterialIdFromRef(material?.materialPreset) ?? material?.material?.id ?? undefined

  return getCatalogMaterialById(catalogId)
}

const BROWSER_IMAGE = /\.(?:webp|png|jpe?g|avif|gif)(?:[?#]|$)/i

/** A material's own swatch: its colour, under its texture where a browser can show it. */
function inlineMaterialSwatch(material: MaterialSchema): MaterialSwatch {
  const color = material.properties?.color ?? '#ffffff'
  const url = material.texture?.url
  if (!url || !BROWSER_IMAGE.test(url)) return { color, imageUrl: null, tinted: false }
  // The colour tints the texture, as in 3D (colour × map); white leaves it as is.
  return { color, imageUrl: url, tinted: !/^#(?:fff|ffffff)$/i.test(color) }
}

/**
 * What the active-material card shows for the brush: a catalog material, a
 * scene material, or a material held inline — the eyedropper takes one off a
 * custom surface or a model as it is drawn. Only an empty brush has none.
 */
export function describeActivePaintMaterial(
  material: ActivePaintMaterial | null | undefined,
  sceneMaterial: SceneMaterial | undefined,
): { swatch: MaterialSwatch | null; name: string; source: string } {
  const catalogItem = getCatalogEntryForActivePaintMaterial(material)
  if (catalogItem)
    return {
      swatch: getMaterialSwatch(catalogItem),
      name: catalogItem.label,
      source: catalogItem.category.charAt(0).toUpperCase() + catalogItem.category.slice(1),
    }
  if (sceneMaterial)
    return {
      swatch: inlineMaterialSwatch(sceneMaterial.material),
      name: sceneMaterial.name,
      source: 'Scene material',
    }
  if (material?.material)
    return { swatch: inlineMaterialSwatch(material.material), name: 'Custom', source: 'Picked' }
  return { swatch: null, name: 'No material chosen', source: 'Pick one below' }
}

export function getActivePaintMaterialLabel(material: ActivePaintMaterial | null | undefined) {
  return getCatalogEntryForActivePaintMaterial(material)?.label ?? 'Custom'
}

export function buildRoofSurfaceMaterialPatch(
  node: RoofNode,
  targetRole: RoofSurfaceMaterialRole,
  material: MaterialSchema | undefined,
  materialPreset: string | undefined,
): Partial<RoofNode> {
  const nextSurfaceMaterial = { material, materialPreset }
  const nextTop =
    targetRole === 'top' ? nextSurfaceMaterial : getEffectiveRoofSurfaceMaterial(node, 'top')
  const nextEdge =
    targetRole === 'edge' ? nextSurfaceMaterial : getEffectiveRoofSurfaceMaterial(node, 'edge')
  const nextWall =
    targetRole === 'wall' ? nextSurfaceMaterial : getEffectiveRoofSurfaceMaterial(node, 'wall')

  return {
    topMaterial: nextTop.material,
    topMaterialPreset: nextTop.materialPreset,
    edgeMaterial: nextEdge.material,
    edgeMaterialPreset: nextEdge.materialPreset,
    wallMaterial: nextWall.material,
    wallMaterialPreset: nextWall.materialPreset,
    material: undefined,
    materialPreset: undefined,
  }
}

/**
 * Build a per-segment paint patch for one of the three surface roles. The
 * segment ends up with role-specific fields set (and the legacy catch-all
 * `material` cleared) so subsequent reads pick the role override over any
 * parent-roof fallback.
 */
export function buildRoofSegmentSurfaceMaterialPatch(
  node: RoofSegmentNode,
  targetRole: RoofSegmentSurfaceMaterialRole,
  material: MaterialSchema | undefined,
  materialPreset: string | undefined,
): Partial<RoofSegmentNode> {
  const nextSurfaceMaterial = { material, materialPreset }
  const nextTop =
    targetRole === 'top' ? nextSurfaceMaterial : getEffectiveSegmentSurfaceMaterial(node, 'top')
  const nextEdge =
    targetRole === 'edge' ? nextSurfaceMaterial : getEffectiveSegmentSurfaceMaterial(node, 'edge')
  const nextWall =
    targetRole === 'wall' ? nextSurfaceMaterial : getEffectiveSegmentSurfaceMaterial(node, 'wall')

  return {
    topMaterial: nextTop.material,
    topMaterialPreset: nextTop.materialPreset,
    edgeMaterial: nextEdge.material,
    edgeMaterialPreset: nextEdge.materialPreset,
    wallMaterial: nextWall.material,
    wallMaterialPreset: nextWall.materialPreset,
    material: undefined,
    materialPreset: undefined,
  }
}

/**
 * Clear every painted material on a node back to its default. Works for any
 * kind without per-type knowledge: it nulls the catch-all `material` /
 * `materialPreset` plus any role field (`*Material` / `*MaterialPreset`) that
 * the node actually carries. For a roof it also resets every child segment, so
 * a single call defaults the whole roof system. `updateNode` merges patches
 * shallowly without re-validation, so the `undefined` values land as cleared
 * fields and the renderer falls back to the theme defaults.
 */
export function buildResetSurfaceMaterialUpdates(
  nodes: Record<string, AnyNode>,
  node: AnyNode,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const clearPatch = (target: AnyNode): Partial<AnyNode> => {
    const patch: Record<string, undefined> = {}
    for (const key of Object.keys(target)) {
      if (
        key === 'material' ||
        key === 'materialPreset' ||
        key === 'slots' ||
        key.endsWith('Material') ||
        key.endsWith('MaterialPreset')
      ) {
        patch[key] = undefined
      }
    }
    return patch as Partial<AnyNode>
  }

  const updates: { id: AnyNodeId; data: Partial<AnyNode> }[] = [
    { id: node.id as AnyNodeId, data: clearPatch(node) },
  ]

  for (const childId of (node as { children?: AnyNodeId[] }).children ?? []) {
    const part = nodes[childId]
    if (isNativeRoofSegment(part)) updates.push({ id: childId, data: clearPatch(part) })
  }

  return updates
}

export function resolveActivePaintMaterialFromSelection(params: {
  materials?: Record<SceneMaterialId, SceneMaterial>
  nodes: Record<string, any>
  selectedId: string | null
  selectedMaterialTarget: {
    nodeId: string
    role: string
  } | null
}): ActivePaintMaterial | null {
  const { nodes, selectedId, selectedMaterialTarget } = params
  if (!(selectedId && selectedMaterialTarget) || selectedMaterialTarget.nodeId !== selectedId)
    return null

  const selectedNode = nodes[selectedId]
  if (!selectedNode) return null

  const paint = nodeRegistry.forNode(selectedNode)?.capabilities?.paint
  const picked = {
    ...paint?.getEffectiveMaterial?.({
      node: selectedNode,
      role: selectedMaterialTarget.role,
      nodes,
      materials: params.materials,
    }),
    sourceTarget: (paint?.materialTarget ?? selectedNode.type) as PaintableMaterialTarget,
  }
  return hasActivePaintMaterial(picked) ? picked : null
}

export function resolvePaintTargetFromSelection(params: {
  nodes: Record<string, any>
  selectedId: string | null
}): PaintableMaterialTarget | null {
  const { nodes, selectedId } = params
  if (!selectedId) return null

  const selectedNode = nodes[selectedId]
  if (!selectedNode) return null

  const paint = nodeRegistry.forNode(selectedNode)?.capabilities?.paint
  return paint ? ((paint.materialTarget ?? selectedNode.type) as PaintableMaterialTarget) : null
}
