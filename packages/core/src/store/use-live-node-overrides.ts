import type { Preview } from '../document/types'
import type { AnyNode } from '../schema/types'
import { livePreviewsVisible } from './live-previews'
import { createTransientFacade } from './transient-facade'

export type LiveNodeOverrides = Record<string, unknown>

type LiveNodeOverrideState = {
  overrides: Map<string, LiveNodeOverrides>
  /** Nodes the edit in hand would add: shown and taken back with what it changes. */
  added: Map<string, AnyNode>
  set(nodeId: string, values: LiveNodeOverrides): void
  setMany(entries: ReadonlyArray<readonly [string, LiveNodeOverrides]>): void
  get(nodeId: string): LiveNodeOverrides | undefined
  clear(nodeId: string): void
  clearFields(nodeId: string, keys: readonly string[]): void
  clearAll(): void
}

type OverrideMap = NonNullable<Preview['overrides']>
let followersFor: (preview: Preview) => OverrideMap = () => ({})
/** Installed by the live store, which owns the spatial grid and dirty marks. */
export function registerOverrideFollowers(resolve: typeof followersFor) {
  followersFor = resolve
}

const useLiveNodeOverrides = createTransientFacade<LiveNodeOverrideState>(
  'use-live-node-overrides',
  { overrides: 'overrides', added: 'added' },
  (set, get) => ({
    overrides: new Map(),
    added: new Map(),
    set: (nodeId, values) =>
      set((state) => {
        const next = new Map(state.overrides)
        next.set(nodeId, { ...(next.get(nodeId) ?? {}), ...values })
        return { overrides: next }
      }),
    // Batch update — one Map clone + one zustand notification regardless
    // of entry count, so a drag publishing to N linked walls re-renders
    // subscribers (WallSystem, FloorplanRegistryLayer) once per tick
    // instead of N+1 times.
    setMany: (entries) =>
      set((state) => {
        if (entries.length === 0) return state
        const next = new Map(state.overrides)
        for (const [nodeId, values] of entries) {
          next.set(nodeId, { ...(next.get(nodeId) ?? {}), ...values })
        }
        return { overrides: next }
      }),
    get: (nodeId) => get().overrides.get(nodeId),
    clear: (nodeId) =>
      set((state) => {
        const next = new Map(state.overrides)
        next.delete(nodeId)
        return { overrides: next }
      }),
    clearFields: (nodeId, keys) =>
      set((state) => {
        const current = state.overrides.get(nodeId)
        if (!current) return state

        const nextValues = { ...current }
        for (const key of keys) {
          delete nextValues[key]
        }

        const next = new Map(state.overrides)
        if (Object.keys(nextValues).length === 0) {
          next.delete(nodeId)
        } else {
          next.set(nodeId, nextValues)
        }
        return { overrides: next }
      }),
    clearAll: () => set({ overrides: new Map(), added: new Map() }),
  }),
  (preview) => followersFor(preview),
)

/**
 * Merge any live override for `node` into a fresh copy. Spread semantics —
 * override fields win, untouched fields stay. Returns the input unchanged
 * when no override exists, so the caller can use the result directly
 * without an extra "did anything change" check.
 */
export function getEffectiveNode<T extends { id: string }>(node: T): T {
  return overridden(node, useLiveNodeOverrides)
}

/** For what draws the scene. */
export const useDrawnOverrides = useLiveNodeOverrides.drawn

/** `getEffectiveNode` for what draws the scene. */
export function getDrawnNode<T extends { id: string }>(node: T): T {
  return overridden(node, useDrawnOverrides)
}

function overridden<T extends { id: string }>(node: T, { getState }: typeof useDrawnOverrides): T {
  if (!livePreviewsVisible()) return node
  const override = getState().overrides.get(node.id)
  if (!override || Object.keys(override).length === 0) return node
  return { ...node, ...override } as T
}

export default useLiveNodeOverrides
