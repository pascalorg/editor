import {
  type AnyNode,
  type AnyNodeId,
  CEILING_RIBS_ROLE,
  CEILING_RIBS_SLOT_DEFAULT,
  CEILING_SLOT_DEFAULT_COLOR,
  CEILING_SURFACE_ROLE,
  type CeilingNode,
  type CeilingScriptPaintRefusal,
  ceilingPaintRegions,
  ceilingRegionsOwner,
  ceilingScriptPaintRefusal,
  type MaterialSchema,
  type PaintCapability,
  type PaintPatchArgs,
  type PaintPreviewArgs,
  parseCeilingRegionRole,
  parseMaterialRef,
  type SceneMaterialId,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import type { CompilerStandIn } from '@pascal-app/viewer/engine'
import type { Material, Mesh, Object3D } from 'three'
import { createSlotPaintCapability, resolveSlotPaintMaterialRef } from '../shared/slot-paint'
import { swapPreviewMaterial } from '../shared/swap-preview-material'
import {
  ceilingOrnamentMaterial,
  getCeilingMaterials,
  resolveCeilingFinish,
  resolveCeilingOrnamentFinish,
} from './materials'

/**
 * Ceiling paint on the unified slot model. A ceiling's own finish is its
 * `surface` slot (`node.slots.surface`); a painted part of it is a region —
 * the room's (`zone.ceiling.regions`) for an automatic ceiling, the ceiling's
 * own (`ceiling.regions`) for a manual one — drawn as its own mesh tagged
 * `region:<id>`. A click lands on what shows there. Previews swap the ceiling's
 * room-facing material on exactly the
 * mesh the click would change, so the hover matches the committed result.
 */

function paintedMesh(root: Object3D, role: string): Mesh | null {
  let found: Mesh | null = null
  root.traverse((object) => {
    if (!found && object.userData.paintRole === role) found = object as Mesh
  })
  return found
}

function applyCeilingPreview({ node, role, material, materialPreset, root }: PaintPreviewArgs) {
  const shading = useViewer.getState().shading
  if (role === CEILING_RIBS_ROLE) {
    // Ribs face the room, unlike the back-drawn underside.
    const shown = resolveCeilingOrnamentFinish(
      materialPreset ?? material ?? CEILING_RIBS_SLOT_DEFAULT,
      useScene.getState().materials,
      shading,
    )
    if (root.userData.compilerStandIn) {
      const frame = root as CompilerStandIn
      return frame.compiler.previewMaterials(frame.nodeId, (part) =>
        part.metadata?.paintRole === role ? shown : null,
      )
    }
    const ribs = paintedMesh(root, role)
    if (!ribs) return null
    return shown ? swapPreviewMaterial(ribs, shown) : () => {}
  }
  const finish = resolveCeilingFinish(
    materialPreset ?? material,
    useScene.getState().materials,
    shading,
  )
  const erasing = material === undefined && materialPreset === undefined
  if (root.userData.compilerStandIn) {
    const frame = root as CompilerStandIn
    const ceiling = node as CeilingNode
    const resolve = (value: Parameters<typeof resolveCeilingFinish>[0]) =>
      resolveCeilingFinish(value, useScene.getState().materials, shading)
    const shown =
      finish ??
      (erasing
        ? ((role === CEILING_SURFACE_ROLE
            ? null
            : (resolve(ceiling.slots?.surface) ??
              resolve(ceiling.materialPreset) ??
              resolve(ceiling.material))) ??
          getCeilingMaterials(CEILING_SLOT_DEFAULT_COLOR, shading).bottomMaterial)
        : null)
    // An ornament with no finish of its own follows the ceiling's.
    const { materials } = useScene.getState()
    const ornament =
      role !== CEILING_SURFACE_ROLE
        ? null
        : erasing
          ? ceilingOrnamentMaterial(undefined, {}, materials, shading)
          : resolveCeilingOrnamentFinish(materialPreset ?? material, materials, shading)
    return frame.compiler.previewMaterials(frame.nodeId, (part) =>
      part.metadata?.paintRole === role
        ? shown
        : part.metadata?.wearsCeilingFinish
          ? ornament
          : null,
    )
  }
  const mesh = root as Mesh
  if (!mesh.isMesh) return null
  if (role === CEILING_SURFACE_ROLE) {
    // Erasing shows the default the ceiling returns to.
    const shown =
      finish ??
      (erasing ? getCeilingMaterials(CEILING_SLOT_DEFAULT_COLOR, shading).bottomMaterial : null)
    if (!shown) return () => {}
    return swapPreviewMaterial(mesh, shown)
  }
  const region = paintedMesh(mesh, role)
  if (!region) return null
  // An erased region shows the ceiling's own finish under it.
  const preview: Material | null = finish ? finish : erasing ? (mesh.material as Material) : null
  return preview ? swapPreviewMaterial(region, preview) : () => {}
}

/** Repaint a region, or remove it for the eraser, in one history step. */
function commitCeilingRegion(
  ceiling: CeilingNode,
  regionId: string,
  material: MaterialSchema | undefined,
  materialPreset: string | undefined,
) {
  const state = useScene.getState()
  const resolution = resolveSlotPaintMaterialRef(state.materials, material, materialPreset)
  if (!resolution) return
  const { ref, newSceneMaterial } = resolution
  const owner = ceilingRegionsOwner(ceiling)
  useScene.setState((current) => {
    if (current.readOnly) return current
    const node = current.nodes[owner.id as AnyNodeId]
    const regions =
      node?.type === 'zone'
        ? (node.ceiling?.regions ?? [])
        : node?.type === 'ceiling'
          ? (node.regions ?? [])
          : null
    if (!(node && regions?.some((region) => region.id === regionId))) return current
    const next = ref
      ? regions.map((region) => (region.id === regionId ? { ...region, finish: ref } : region))
      : regions.filter((region) => region.id !== regionId)
    const updated = (
      node.type === 'zone'
        ? { ...node, ceiling: { ...node.ceiling, regions: next.length ? next : undefined } }
        : { ...node, regions: next.length ? next : undefined }
    ) as AnyNode
    return {
      ...(newSceneMaterial
        ? { materials: { ...current.materials, [newSceneMaterial.id]: newSceneMaterial } }
        : {}),
      nodes: { ...current.nodes, [owner.id]: updated },
    }
  })
  useScene.getState().markDirty(ceiling.id as AnyNodeId)
}

function regionFinish(
  ceiling: CeilingNode,
  regionId: string,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
) {
  return ceilingPaintRegions(ceiling, nodes).find((region) => region.id === regionId)?.finish
}

const base = createSlotPaintCapability({
  resolveRole: ({ hitObject }) => {
    const role = hitObject?.userData?.paintRole
    return typeof role === 'string' && (role === CEILING_RIBS_ROLE || parseCeilingRegionRole(role))
      ? role
      : CEILING_SURFACE_ROLE
  },
  applyPreview: applyCeilingPreview,
  legacyEffective: (node: AnyNode, role) => {
    if (role !== CEILING_SURFACE_ROLE) return null
    const ceiling = node as CeilingNode
    if (ceiling.materialPreset || ceiling.material) {
      return { material: ceiling.material, materialPreset: ceiling.materialPreset }
    }
    return null
  },
})

export const ceilingPaint: PaintCapability & {
  commit: (args: PaintPatchArgs) => undefined | CeilingScriptPaintRefusal
} = {
  ...base,
  roleLabel: (_node, role) =>
    role === CEILING_RIBS_ROLE ? 'Ribs' : parseCeilingRegionRole(role) ? 'Painted part' : null,
  buildPatch: (args: PaintPatchArgs) =>
    parseCeilingRegionRole(args.role) ? {} : base.buildPatch(args),
  commit: (args: PaintPatchArgs) => {
    const refusal = ceilingScriptPaintRefusal(useScene.getState().nodes, args.node, args.role)
    if (refusal) return refusal
    const regionId = parseCeilingRegionRole(args.role)
    if (!regionId) {
      base.commit?.(args)
      return
    }
    commitCeilingRegion(args.node as CeilingNode, regionId, args.material, args.materialPreset)
  },
  getEffectiveMaterial: (args) => {
    const regionId = parseCeilingRegionRole(args.role)
    if (!regionId) return base.getEffectiveMaterial?.(args) ?? null
    const finish = regionFinish(args.node as CeilingNode, regionId, args.nodes)
    if (finish === undefined) return null
    if (typeof finish !== 'string')
      return { material: finish as MaterialSchema, materialPreset: undefined }
    const parsed = parseMaterialRef(finish)
    if (parsed?.kind === 'library') return { material: undefined, materialPreset: finish }
    if (parsed?.kind === 'scene') {
      const sceneMaterial = args.materials?.[parsed.id as SceneMaterialId]
      if (sceneMaterial) return { material: sceneMaterial.material, materialPreset: undefined }
    }
    return null
  },
}
