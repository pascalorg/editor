import { type AnyNode, nodeRegistry, sceneRegistry } from '@pascal-app/core'
import { viewerContribution, viewerContributionOfKind } from './viewer-contribution'

/** Doors and windows: what a visitor opens and closes, so its solid changes while the house stands. */
export const isOpening = (node: AnyNode) => viewerContribution(node)?.opens === true

/** The mounted nodes of every kind that opens. */
export const openingIds: Iterable<string> = {
  *[Symbol.iterator]() {
    for (const [kind] of nodeRegistry.entries())
      if (viewerContributionOfKind(kind)?.opens) yield* sceneRegistry.byType[kind] ?? []
  },
}
