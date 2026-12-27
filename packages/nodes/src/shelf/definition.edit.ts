import type {
  CanonicalHandleDescriptor as HandleDescriptor,
  ShelfNode as ShelfNodeType,
} from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { restingFloorplanAffectedIds } from '../shared/resting-surface-plan'
import { shelfPaint } from './paint'
import { shelfParametrics } from './parametrics'
import type { ShelfNode } from './schema'

const SIDE_HANDLE_OFFSET = 0.18

const HEIGHT_HANDLE_OFFSET = 0.22

const MIN_SHELF_WIDTH = 0.3

const MIN_SHELF_DEPTH = 0.1

const MIN_SHELF_HEIGHT = 0.05

// Width arrow — anchor='center' so dragging the +X side grows the full
// width symmetrically (both edges move ±delta), matching the column /
// elevator pattern.
function shelfWidthHandle(): HandleDescriptor<ShelfNodeType> {
  return {
    kind: 'extent',
    axis: 'x',
    anchor: 'center',
    min: MIN_SHELF_WIDTH,
    currentValue: (n) => n.width,
    apply: (_n, newValue) => ({ width: newValue }),
    placement: {
      position: (n) => [n.width / 2 + SIDE_HANDLE_OFFSET, n.height / 2, 0],
    },
  }
}

// Depth arrow — symmetric on the +Z side.
function shelfDepthHandle(): HandleDescriptor<ShelfNodeType> {
  return {
    kind: 'extent',
    axis: 'z',
    anchor: 'center',
    min: MIN_SHELF_DEPTH,
    currentValue: (n) => n.depth,
    apply: (_n, newValue) => ({ depth: newValue }),
    placement: {
      position: (n) => [0, n.height / 2, n.depth / 2 + SIDE_HANDLE_OFFSET],
    },
  }
}

// Height arrow — anchor='min' so the base stays on the floor and the
// top edge follows the cursor.
function shelfHeightHandle(): HandleDescriptor<ShelfNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    min: MIN_SHELF_HEIGHT,
    currentValue: (n) => n.height,
    apply: (_n, newValue) => ({ height: newValue }),
    placement: {
      position: (n) => [0, n.height + HEIGHT_HANDLE_OFFSET, 0],
    },
  }
}

function shelfHandles(_node: ShelfNodeType): HandleDescriptor<ShelfNodeType>[] {
  return [shelfWidthHandle(), shelfDepthHandle(), shelfHeightHandle()]
}

export const shelfEditContribution: NodeEditContribution<typeof ShelfNode> = {
  snapProfile: 'item',
  facingIndicator: true,
  capabilities: {
    paint: shelfPaint,
  },
  parametrics: shelfParametrics,
  handles: shelfHandles,
  floorplanAffectedIds: restingFloorplanAffectedIds,
  placement: {
    goesOn: [{ facing: 'up', takes: 'load', carries: false }],
    pose: 'vertical',
    parent: 'level',
  },
  drafting: { surfaceQuery: true },
  preview: () => import('./preview'),
}
