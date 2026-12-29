import {
  getMaterialPresetByRef,
  getSceneMaterialIdFromRef,
  parseMaterialColor,
} from '@pascal-app/core'

/** One authored material of an item's model: the slot its name declares and the ref it curates. */
export type ItemMaterialSource = { slotId: string | null; curatedRef: string | undefined }

type SceneMaterialRecord = Readonly<Record<string, unknown>>

/** Whether `resolveMaterialRef` gives a material for this ref: a colour, or a ref that exists. */
function materialRefResolves(ref: string | undefined, materials: SceneMaterialRecord): boolean {
  if (!ref) return false
  if (parseMaterialColor(ref)) return true
  const sceneId = getSceneMaterialIdFromRef(ref)
  if (sceneId !== null) return sceneId in materials
  return getMaterialPresetByRef(ref) !== null
}

/**
 * Ids of the scene materials an item resolves, slot by slot as the renderer does: the slot's
 * override on the node, and the ref the model curates only where no override stands in for it.
 * An override that resolves masks the curated ref, so an edit to the masked material is none of
 * this item's business; one that dangles falls back to it. A material outside any slot keeps
 * its authored look and reads nothing. Sorted and unique: the same refs give the same list.
 */
export function itemSceneMaterialIds(
  slots: Readonly<Record<string, string>> | undefined,
  sources: Iterable<ItemMaterialSource>,
  materials: SceneMaterialRecord,
): string[] {
  const ids = new Set<string>()
  for (const { slotId, curatedRef } of sources) {
    if (slotId === null) continue
    const override = slots?.[slotId]
    const overrideId = getSceneMaterialIdFromRef(override)
    if (overrideId) ids.add(overrideId)
    const curatedId = getSceneMaterialIdFromRef(curatedRef)
    if (curatedId && !materialRefResolves(override, materials)) ids.add(curatedId)
  }
  return [...ids].sort()
}

/**
 * The entries of the scene's material record an item reads. Shallow-equal across an edit to any
 * other material, which is what keeps one repaint from re-resolving every item in the scene.
 */
export function pickSceneMaterials<M>(
  materials: Readonly<Record<string, M>>,
  ids: readonly string[],
): Record<string, M> {
  const picked: Record<string, M> = {}
  for (const id of ids) {
    const material = materials[id]
    if (material !== undefined) picked[id] = material
  }
  return picked
}
