import { type AnyNodeId, getSceneDocument, useScene } from '@pascal-app/core'

export function getPlacementMetadataRecord(metadata: unknown): Record<string, unknown> {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return {}
  }

  return metadata as Record<string, unknown>
}

export function addFreshPlacementMetadata(metadata: unknown): Record<string, unknown> {
  return {
    ...getPlacementMetadataRecord(metadata),
    isNew: true,
  }
}

export function isFreshPlacementMetadata(metadata: unknown): boolean {
  return getPlacementMetadataRecord(metadata).isNew === true
}

export function stripPlacementMetadataFlags(
  metadata: Record<string, unknown>,
): Record<string, unknown>
export function stripPlacementMetadataFlags(metadata: unknown): unknown
export function stripPlacementMetadataFlags(metadata: unknown): unknown {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return metadata
  }

  const nextMeta = { ...(metadata as Record<string, unknown>) }
  delete nextMeta.isNew
  delete nextMeta.isTransient
  delete nextMeta.keepsHeight
  return nextMeta
}

/**
 * Whether a node is a draft of this session, which goes when it is put away, or not in the scene
 * yet. The scene's own record of its drafts says so: a saved node can still carry the mark.
 */
export const isUnplaced = (id: AnyNodeId): boolean =>
  !getSceneDocument(useScene.freshDraftIds()).nodes[id]
