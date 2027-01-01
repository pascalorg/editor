import { type AnyNodeDefinition, type AnyNodeId, useScene } from '@pascal-app/core'

/** The node a kind is drawn in: the one of its scope that holds what is selected. */
export function drawingParentId(
  definition: Pick<AnyNodeDefinition, 'floorplanScope'> | undefined,
  {
    levelId,
    buildingId,
    of,
  }: { levelId?: string | null; buildingId?: string | null; of?: string | null },
): string | null {
  const parentKind = definition?.floorplanScope ?? 'level'
  const get = (id: string) => useScene.document.get(id as AnyNodeId)
  let id =
    of ??
    levelId ??
    buildingId ??
    useScene.getState().rootNodeIds.find((root) => get(root)?.type === parentKind) ??
    null
  while (id && get(id)?.type !== parentKind) id = get(id)?.parentId ?? null
  return id
}
