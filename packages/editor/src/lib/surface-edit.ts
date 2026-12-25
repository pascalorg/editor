import { type AnyNode, type AnyNodeId, isDerivedNode, useScene } from '@pascal-app/core'

/**
 * Writes one hand edit. Reshaping or moving a room's own floor or ceiling makes it the person's:
 * that goes through the one detachment, which keeps what the room held for it (its painted
 * regions), whichever view or gesture made the edit. Everything else is an ordinary write.
 */
export function writeSurfaceEdit(
  id: AnyNodeId,
  patch: Partial<AnyNode>,
  write: (patch: Partial<AnyNode>) => void,
) {
  if ('polygon' in patch && isDerivedNode(useScene.document.get(id)))
    useScene.getState().detachDerivedNode(id, patch)
  else write(patch)
}
