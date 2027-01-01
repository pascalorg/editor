import type { Material, MeshPhysicalMaterial } from 'three'

// Glass-like transparency threshold: any standard material authored as
// `transparent` with opacity below this gets the fresnel treatment.
export const GLASS_OPACITY_THRESHOLD = 0.6

/** Glass lets light through; shadow maps would otherwise treat it as a solid panel. */
export function materialCastsShadow(material: Material | Material[]): boolean {
  const materials = Array.isArray(material) ? material : [material]
  return !materials.some(
    (entry) =>
      (entry as MeshPhysicalMaterial).transmission > 0 ||
      (entry.transparent && entry.opacity < GLASS_OPACITY_THRESHOLD),
  )
}

const SHADOW_AFFECTING_NODES = [
  'opacityNode',
  'alphaTestNode',
  'maskNode',
  'depthNode',
  'positionNode',
  'vertexNode',
  'fragmentNode',
  'outputNode',
  'castShadowNode',
  'maskShadowNode',
  'castShadowPositionNode',
] as const

function isOpaqueShadowColorNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const candidate = node as {
    isShadowOpaqueColorNode?: boolean
    constructor?: { name?: string }
  }
  return (
    candidate.isShadowOpaqueColorNode === true ||
    candidate.constructor?.name === 'ShadowOpaqueColorNode'
  )
}

/** Only ordinary opaque surfaces can prove a paint/tint leaves shadow depth unchanged. */
export function opaqueShadowState(material: Material): string | null {
  const m = material as Material & Record<string, unknown>
  const userData = m.userData as
    | { pendingTextures?: number; pendingShadowTextures?: number }
    | undefined
  const hasPendingShadowTextures =
    typeof userData?.pendingShadowTextures === 'number'
      ? userData.pendingShadowTextures > 0
      : Boolean(userData?.pendingTextures)
  const hasShadowColorNode = m.colorNode != null && !isOpaqueShadowColorNode(m.colorNode)
  const hasShadowNode = hasShadowColorNode || SHADOW_AFFECTING_NODES.some((key) => m[key] != null)
  if (
    m.transparent ||
    m.opacity !== 1 ||
    m.alphaTest !== 0 ||
    m.alphaHash ||
    m.alphaMap ||
    m.displacementMap ||
    (m.displacementScale !== undefined && m.displacementScale !== 1 && m.displacementScale !== 0) ||
    (m.displacementBias !== undefined && m.displacementBias !== 0) ||
    (m.clippingPlanes as unknown[] | null)?.length ||
    hasPendingShadowTextures ||
    hasShadowNode
  )
    return null
  return [m.side, m.shadowSide, m.visible, materialCastsShadow(material)].join('|')
}
