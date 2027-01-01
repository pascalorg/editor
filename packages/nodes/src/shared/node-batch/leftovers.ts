/**
 * The loose nodes worth offering again after a wave, given the level of each. A wave offers all it
 * has of a level together, so meshes that found no mate in it can only find one among the loose
 * nodes of their level that sat the wave out. The same set again would only be refused again.
 */
export function leftoversToReoffer(
  unmatchedLevels: ReadonlySet<string>,
  wave: readonly { nodeId: string }[],
  loose: ReadonlyMap<string, string>,
): string[] {
  const offered = new Set(wave.map(({ nodeId }) => nodeId))
  const levels = new Set<string>()
  for (const [nodeId, levelId] of loose) {
    if (unmatchedLevels.has(levelId) && !offered.has(nodeId)) levels.add(levelId)
  }
  return [...loose.keys()].filter((nodeId) => levels.has(loose.get(nodeId)!))
}
