import {
  GLAZED_ROOF_SLOTS,
  getEffectiveRoofSurfaceMaterial,
  getEffectiveSegmentSurfaceMaterial,
  getRoofGlazing,
  getRoofWallBandMaterial,
  getSegmentFasciaMaterial,
  isGlazedRoofSegment,
  type RoofNode,
  type RoofSegmentNode,
} from '@pascal-app/core'
import type { MaterialSlotDescriptor } from '@pascal-app/core/geometry'

export function roofMaterialSlots(
  node: RoofNode | RoofSegmentNode,
  parent?: RoofNode,
  cladding?: string | null,
  face?: string | null,
): MaterialSlotDescriptor[] {
  if (node.type === 'roof-segment' && isGlazedRoofSegment(node)) {
    const config = getRoofGlazing(node)
    const slots = GLAZED_ROOF_SLOTS.map(
      (slotId, index): MaterialSlotDescriptor => ({
        slotId,
        materialRef: node.slots?.[slotId],
        shader: 'standard',
        surfaceRole: index === 1 ? 'glazing' : 'roof',
        default: {
          color: index === 1 ? config.glassColor : config.frameColor,
          transparent: index === 1,
          opacity: index === 1 ? config.glassOpacity : 1,
          roughness: index === 1 ? config.glassRoughness : 0.4,
          metalness: index === 0 ? 0.65 : 0,
        },
        parameters: { depthWrite: index !== 1 },
      }),
    )
    return [...slots, { ...slots[0]!, slotId: 'frame-back' }]
  }
  const spec = (role: 'top' | 'edge' | 'wall') =>
    node.type === 'roof'
      ? getEffectiveRoofSurfaceMaterial(node, role)
      : getEffectiveSegmentSurfaceMaterial(
          node,
          role,
          parent ? getEffectiveRoofSurfaceMaterial(parent, role) : undefined,
        )
  const trimDefault = cladding ?? 'library:concrete-drywall'
  const make = (
    slotId: string,
    value: ReturnType<typeof spec> | null | undefined,
    defaultRef: string,
    surfaceRole = 'roof',
  ): MaterialSlotDescriptor => ({
    slotId,
    materialRef: value?.materialPreset,
    material: value?.material,
    defaultRef,
    surfaceRole,
    shader: 'default',
  })
  const edge = spec('edge'),
    wall = spec('wall')
  const heel =
    getRoofWallBandMaterial(node, 'heel') ??
    (parent ? getRoofWallBandMaterial(parent, 'heel') : undefined)
  return [
    make('edge', edge, trimDefault),
    make('wall', wall, 'library:preset-softwhite', 'ceiling'),
    make(
      'fascia',
      node.type === 'roof-segment' ? (getSegmentFasciaMaterial(node) ?? wall) : wall,
      'library:preset-softwhite',
      'ceiling',
    ),
    {
      ...make('top', spec('top'), 'library:roof-terracottatiles'),
      ...(node.type === 'roof-segment' && node.fittedSurface ? { variant: 'fitted-roof' } : {}),
    },
    make('heel', heel, face ?? trimDefault),
    make(
      'gable-left',
      node.type === 'roof-segment' ? (getRoofWallBandMaterial(node, 'gable-left') ?? edge) : edge,
      trimDefault,
    ),
    make(
      'gable-right',
      node.type === 'roof-segment' ? (getRoofWallBandMaterial(node, 'gable-right') ?? edge) : edge,
      trimDefault,
    ),
  ]
}
