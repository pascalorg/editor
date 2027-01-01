import { getScaledDimensions, type ItemNode } from '@pascal-app/core'
import type { ViewerContribution } from '@pascal-app/viewer'
import { Color } from 'three'

/** The darkest opaque finish of a model: upholstery, wood and leather rather than white trims. */
function mainFinish(item: ItemNode): string | undefined {
  const slots = item.source?.manifest?.slots
  if (!Array.isArray(slots)) return undefined
  let darkest = Number.POSITIVE_INFINITY
  let finish: string | undefined
  for (const slot of slots) {
    if (slot.transparent || slot.emissive || !slot.color) continue
    const { r, g, b } = new Color(slot.color)
    if (r + g + b >= darkest) continue
    darkest = r + g + b
    finish = slot.color
  }
  return finish
}

/** An item is furniture, but for a lamp that hangs from the ceiling. */
export const itemFurniture: ViewerContribution['furniture'] = (node) => {
  const item = node as ItemNode
  if (item.asset.attachTo === 'ceiling') return null
  return { size: getScaledDimensions(item), color: mainFinish(item) }
}
