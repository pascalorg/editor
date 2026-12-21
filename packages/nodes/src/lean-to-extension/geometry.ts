import type { GeometryContext, LeanToExtensionNode, SurfaceRole } from '@pascal-app/core'
import { LEAN_TO_SLOT_DEFAULTS, type LeanToSlotId } from '@pascal-app/core'
import {
  type ColorPreset,
  createSurfaceRoleMaterial,
  type RenderShading,
  resolveMaterialRef,
  resolveSlotDefaultMaterial,
} from '@pascal-app/viewer'
import { FrontSide, type Group, type Material } from 'three'
import { readFreestandingCanopyJointMetadata } from './canopy-joint'
import { readLeanToCornerJointMetadata } from './corner-joint'
import { buildLeanToFramingDraft, leanToFacetCount } from './framing-draft'
import { LEAN_TO_EXTENSION_GEOMETRY_REVISION } from './layout'

export { leanToFacetCount }

export function leanToExtensionGeometryKey(node: LeanToExtensionNode): string {
  return JSON.stringify([
    LEAN_TO_EXTENSION_GEOMETRY_REVISION,
    node.canopyForm,
    node.span,
    node.spanArcCenterZ,
    node.spanArcRadius,
    node.projection,
    node.highEdgeHeight,
    node.pitch,
    node.roofThickness,
    node.highOverhang,
    node.lowOverhang,
    node.leftOverhang,
    node.rightOverhang,
    node.coveringType,
    node.beamWidth,
    node.beamHeight,
    node.ledgerDepth,
    node.ledgerHeight,
    node.highSideMode,
    node.ledgerVerticalOffset,
    node.lowBeamInset,
    node.rafterWidth,
    node.rafterHeight,
    node.rafterSpacing,
    node.rafterEndInset,
    node.postWidth,
    node.postDepth,
    node.postCount,
    node.postLayoutMode,
    node.postSpacing,
    node.postInset,
    node.postBracing,
    node.footingStyle,
    node.sideFlashing,
    node.flashingProjection,
    node.flashingHeight,
    node.slots,
    node.framingStrategy,
    node.purlinWidth,
    node.purlinHeight,
    node.purlinSpacing,
    node.leftEndCondition,
    node.rightEndCondition,
    readLeanToCornerJointMetadata(node),
    readFreestandingCanopyJointMetadata(node),
  ])
}

function resolveLeanToSlotMaterial(
  node: LeanToExtensionNode,
  slotId: LeanToSlotId,
  ctx: GeometryContext | undefined,
  shading: RenderShading,
  textures: boolean,
  role: SurfaceRole,
  colorPreset: ColorPreset,
  sceneTheme: string | undefined,
): Material {
  if (!textures) return createSurfaceRoleMaterial(role, colorPreset, FrontSide, sceneTheme)
  const ref = node.slots?.[slotId]
  const slotDefault = LEAN_TO_SLOT_DEFAULTS[slotId]
  return (
    (ref ? resolveMaterialRef(ref, ctx?.materials, shading) : null) ??
    (slotDefault
      ? resolveSlotDefaultMaterial(slotDefault, shading)
      : createSurfaceRoleMaterial(role, colorPreset, FrontSide, sceneTheme))
  )
}

export function buildLeanToExtensionGeometry(
  node: LeanToExtensionNode,
  ctx?: GeometryContext,
  shading: RenderShading = 'rendered',
  textures = true,
  colorPreset: ColorPreset = 'clay',
  sceneTheme?: string,
): Group {
  const slotMaterials = new Map<LeanToSlotId, Material>()
  const getSlotMaterial = (slotId: LeanToSlotId, role: SurfaceRole) => {
    let cached = slotMaterials.get(slotId)
    if (!cached) {
      cached = resolveLeanToSlotMaterial(
        node,
        slotId,
        ctx,
        shading,
        textures,
        role,
        colorPreset,
        sceneTheme,
      )
      slotMaterials.set(slotId, cached)
    }
    return cached
  }

  return buildLeanToFramingDraft(node, {
    includePreviewRoofAndPosts: !ctx,
    resolveMaterial: (slotId, role) =>
      slotId
        ? getSlotMaterial(slotId, role)
        : createSurfaceRoleMaterial(role, colorPreset, FrontSide, sceneTheme),
  })
}
