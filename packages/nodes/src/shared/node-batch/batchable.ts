import {
  type AnyNode,
  type BatchableConfig,
  itemClipRegistry,
  useInteractive,
} from '@pascal-app/core'
import { isFenceGateSwinging } from '../../fence-feature/walk-pose'

/** One packed allocation per node mesh, for geometry each rebuild replaces. */
export const nodeMeshBatchKey = (node: AnyNode, meshIndex: number) => `${node.id}:${meshIndex}`

export const columnBatchable: BatchableConfig = {
  scope: 'level',
  excluded: (node) => itemClipRegistry.has(node.id),
  settled: (data) => !data.scriptedColumn || data.itemModelSettled === true,
}

/** Ceiling undersides and slab bodies are trimmed by walls and rebuilt in place. */
export const surfaceBatchable: BatchableConfig = {
  scope: 'level',
  batchKey: nodeMeshBatchKey,
  waitsForWalls: true,
}

export const itemBatchable: BatchableConfig = {
  scope: 'level',
  // An animation effect or a registered clip means the item animates its own
  // subtree (a fan's spin) — per-mesh transforms move under a static batch
  // instance. Light effects drive separate light objects, so a lit porch or
  // lamp still batches.
  excluded: (node) =>
    Boolean(
      (
        node as { asset?: { interactive?: { effects?: { kind: string }[] } } }
      ).asset?.interactive?.effects?.some((effect) => effect.kind === 'animation'),
    ) || itemClipRegistry.has(node.id as string),
  // Items hold their dirty mark until the GLB settles. A GLB that ships clips
  // autoplays its first one even without an interactive effect
  // (ItemAnimation's no-effect fallback) — static batching would freeze it.
  settled: (userData) => userData.itemModelSettled === true && userData.itemHasAnimations !== true,
}

// A robot draws once its description and every mesh read have ended, loaded or not (its renderer
// publishes `robotSettled`): until then its dirty mark is held, so scene-ready waits for it.
export const robotBatchable: BatchableConfig = {
  scope: 'level',
  settled: (userData) => userData.robotSettled === true,
}

// Mid-swing openings rebuild per tick off their animation record; the
// completion dirty mark re-joins them at the settled pose. One built from a
// script animates its own subtree (its leaves slide through a clip): under a
// static batch instance the source meshes would move hidden.
export const doorBatchable: BatchableConfig = {
  scope: 'level',
  excluded: (node) =>
    node.id in useInteractive.getState().doorAnimations || itemClipRegistry.has(node.id),
}

export const windowBatchable: BatchableConfig = {
  scope: 'level',
  excluded: (node) =>
    node.id in useInteractive.getState().windowAnimations || itemClipRegistry.has(node.id),
}

/** Static parts share immutable geometry across repeats and rebuild only on edits. */
export const staticBatchable: BatchableConfig = {
  scope: 'level',
}

/** Turbine vents spin only when `spinSpeed` is non-zero; paused turbines batch statically. */
export const turbineVentBatchable: BatchableConfig = {
  scope: 'level',
  excluded: (node) => Boolean((node as { spinSpeed?: number }).spinSpeed),
}

/** A gate swinging in the walkthrough rebuilds every frame; the rebuild that lands it joins again. */
export const fenceGateBatchable: BatchableConfig = {
  scope: 'level',
  excluded: (node) => isFenceGateSwinging(node.id),
}
