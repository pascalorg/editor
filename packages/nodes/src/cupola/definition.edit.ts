import type {
  CupolaNode as CupolaNodeType,
  CanonicalHandleDescriptor as HandleDescriptor,
} from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { roofBindingFields } from '../shared/roof-binding-fields'
import { cupolaPaint } from './paint'
import { cupolaParametrics } from './parametrics'
import type { CupolaNode } from './schema'

const SIDE_HANDLE_OFFSET = 0.3

const HEIGHT_HANDLE_OFFSET = 0.25

// Snug to the cupola corner so the rotate icon stays close to the item.

const MIN_DIM = 0.3

const MIN_HEIGHT = 0.4

function getBodyMidY(n: CupolaNodeType): number {
  return Math.max(0.001, n.height) / 2
}

// Width / depth grow symmetrically from the centre (cupolas are placed by
// their centre on the ridge), so a single centred chevron per axis.
function cupolaWidthHandle(): HandleDescriptor<CupolaNodeType> {
  return {
    kind: 'extent',
    axis: 'x',
    anchor: 'center',
    min: MIN_DIM,
    currentValue: (n) => n.width,
    apply: (_n, newValue) => ({ width: Math.max(MIN_DIM, newValue) }),
    placement: {
      position: (n) => [n.width / 2 + SIDE_HANDLE_OFFSET, getBodyMidY(n), 0],
    },
  }
}

function cupolaDepthHandle(): HandleDescriptor<CupolaNodeType> {
  return {
    kind: 'extent',
    axis: 'z',
    anchor: 'center',
    min: MIN_DIM,
    currentValue: (n) => n.depth,
    apply: (_n, newValue) => ({ depth: Math.max(MIN_DIM, newValue) }),
    placement: {
      position: (n) => [0, getBodyMidY(n), n.depth / 2 + SIDE_HANDLE_OFFSET],
    },
  }
}

function cupolaHeightHandle(): HandleDescriptor<CupolaNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    min: MIN_HEIGHT,
    currentValue: (n) => n.height,
    apply: (_n, newValue) => ({ height: Math.max(MIN_HEIGHT, newValue) }),
    placement: {
      position: (n) => [0, Math.max(n.height, MIN_HEIGHT) + HEIGHT_HANDLE_OFFSET, 0],
    },
  }
}

// `portal: 'grandparent'` on every handle — see box-vent's note. The cupola
// rides the roof→segment→node frame chain, so the handle rig must too, or
// the handles (and rotate arc) render offset from the cupola.
const cupolaHandles: HandleDescriptor<CupolaNodeType>[] = [
  cupolaWidthHandle(),
  cupolaDepthHandle(),
  cupolaHeightHandle(),
].map((h): HandleDescriptor<CupolaNodeType> => ({ ...h, portal: 'grandparent' }))

export const cupolaEditContribution: NodeEditContribution<typeof CupolaNode> = {
  snapProfile: 'item',
  placement: {
    placedFields: roofBindingFields,
    family: 'place-on-surface',
    options: { surfaces: ['roof'], pose: 'normal', parent: 'host' },
  },

  capabilities: {
    paint: cupolaPaint,
  },
  parametrics: cupolaParametrics,
  handles: cupolaHandles,
  preview: () => import('./preview'),
}
