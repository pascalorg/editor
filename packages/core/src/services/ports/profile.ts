/**
 * Area-equivalent round diameter (metres) for a rect cross-section —
 * what a rect trunk advertises on its ports so round fittings / branches
 * mate at a sensible size.
 */
export function equivalentDiameterM(widthM: number, heightM: number): number {
  return 2 * Math.sqrt((widthM * heightM) / Math.PI)
}

/**
 * Area-equivalent round diameter (metres) for a flat-oval cross-section:
 * a rectangle of (width − height) × height plus the two semicircular caps.
 */
export function ovalEquivalentDiameterM(widthM: number, heightM: number): number {
  const minor = Math.min(widthM, heightM)
  const major = Math.max(widthM, heightM)
  const area = (major - minor) * minor + Math.PI * (minor / 2) ** 2
  return 2 * Math.sqrt(area / Math.PI)
}

/** The diameter (metres) a duct segment presents at its ports. */
export function ductPortDiameterM(node: {
  shape?: 'round' | 'rect' | 'oval'
  diameter: number
  width?: number
  height?: number
}): number {
  if (node.shape === 'rect' && node.width && node.height) {
    return equivalentDiameterM(node.width, node.height)
  }
  if (node.shape === 'oval' && node.width && node.height) {
    return ovalEquivalentDiameterM(node.width, node.height)
  }
  return node.diameter
}
