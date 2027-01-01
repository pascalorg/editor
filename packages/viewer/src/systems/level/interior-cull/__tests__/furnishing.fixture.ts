import { afterEach, beforeEach } from 'bun:test'
import {
  type AnyNodeDefinition,
  type Capabilities,
  type Furnishing,
  getScaledDimensions,
  type ItemNode,
  nodeRegistry,
} from '@pascal-app/core'

const onFloor = { indoor: true, onFloor: true } as const
const still = { ...onFloor, still: true } as const
const decor = { ...still, prop: 'decor' } as const

const KINDS: Record<string, Furnishing> = {
  furniture: decor,
  seating: decor,
  chairs: decor,
  armchairs: decor,
  decor,
  'table-lamps': decor,
  clutter: { ...still, prop: 'clutter' },
  bathtubs: still,
  sinks: still,
}
for (const kind of ['plant', 'showers', 'dining-tables', 'stools', 'counters', 'light'])
  KINDS[kind] = onFloor
for (const kind of ['chandelier', 'drapery', 'bed canopy', 'joinery', 'wall art', 'pendant'])
  KINDS[kind] = { indoor: true }

export const declare = (kind: string, capabilities: Capabilities) =>
  nodeRegistry._register({ kind, schemaVersion: 1, capabilities } as unknown as AnyNodeDefinition)

/**
 * Has items say what they are, as the host's definition does: the viewer has none of its own.
 * What a test declares goes with it.
 */
export function furnishTests() {
  let restore: () => void
  beforeEach(() => {
    restore = nodeRegistry._snapshot()
    declare('item', {
      furnishes: (node) => {
        const { asset, source } = node as ItemNode
        const effects = asset.interactive?.effects
        return {
          ...KINDS[asset.category],
          size: getScaledDimensions(node as ItemNode),
          interactive: !!asset.interactive,
          animated:
            !!effects?.some(({ kind }) => kind === 'animation') ||
            !!source?.manifest.animations.length,
          hung: !!asset.attachTo,
        }
      },
    })
    declare('procedural-item', { furnishes: () => ({}) })
  })
  afterEach(() => restore())
}
