import { automaticBoundary } from '../lib/surface-intent'
import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'

export const slabSurfaceHost: SurfaceHost<import('../schema/nodes/slab').SlabNode> = {
  derived: automaticBoundary,
  features: () => ['top'],
  evaluate: (node, feature, u, v) => frame([u, node.elevation, v]),
  supportScope: 'building',
  category: 'floor',
  offers: (_node, feature) =>
    feature === 'top'
      ? { dim: 'surface', facing: 'up', takes: ['load'], carries: false }
      : undefined,
}
