import type { SlotDeclaration } from '../registry/types'
import type { SiteNode } from '../schema'

export type SiteSlotId = 'ground' | 'rock'

/**
 * A Site exposes its parcel ground surface and exposed cliff rock finish for painting, where its
 * ground is the kind that shows them.
 */
export function siteSlots(site: SiteNode): SlotDeclaration[] {
  // Ingress names every site with tiles or breaks as version 2, so its own field says it here.
  if (site.terrainVersion !== 2) return []
  return [
    { slotId: 'ground', label: 'Ground' },
    { slotId: 'rock', label: 'Cliff rock' },
  ]
}
