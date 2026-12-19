import {
  type AnyNodeId,
  canPlaceFenceFeature,
  type FenceFeatureNode,
  type FenceGateNode,
  type FenceOpeningNode,
  fenceFeatureData,
  fenceWithFeatures,
  type ParametricDescriptor,
  type PlacementDefinition,
} from '@pascal-app/core'

import type { FloorplanNodeExtension } from '@pascal-app/editor'

import type { NodeEditContribution } from '../definition-contributions'
import { fenceFeatureFloorplanDependencies } from './floorplan'
import { fenceFeatureHandles } from './handles'
import { FenceFeatureEditor } from './inspector'
import { flipFenceGate, toggleFenceGate } from './interaction'

const placeOnHost: NonNullable<PlacementDefinition<FenceFeatureNode>['placeOnHost']> = (
  node,
  { host, point, side, nodes, free },
) => {
  if (host.type !== 'fence') return null
  const next = {
    ...node,
    parentId: host.id,
    center: point[0],
    ...(node.type === 'fence-gate' && side
      ? { swing: side === 'front' ? ('inward' as const) : ('outward' as const) }
      : {}),
  }
  const fence = fenceWithFeatures(
    host,
    host.children.map((id) => nodes[id]),
  )
  return { node: next, valid: free || canPlaceFenceFeature(fence, fenceFeatureData(next)) }
}

const parametrics: ParametricDescriptor<FenceFeatureNode> = {
  groups: [
    {
      label: 'Settings',
      fields: [{ key: 'center', kind: 'custom', component: FenceFeatureEditor }],
    },
  ],
}

export const fenceGateEditContribution: NodeEditContribution<
  typeof FenceGateNode | typeof FenceOpeningNode
> = {
  floorplanDependencies: fenceFeatureFloorplanDependencies,
  floorplanDependsOnSiblings: true,
  handles: fenceFeatureHandles,
  snapProfile: 'item',
  placement: {
    family: 'hosted-opening',
    placeOnHost,
    options: { hosts: ['fence'], vertical: 'bottom' },
    placedFields: (node) => ({ swing: 'swing' in node ? (node.swing ?? 'inward') : 'inward' }),
  },
  affordanceHints: {
    move: [
      { key: 'Left click', label: 'Place on a fence' },
      { key: 'Esc', label: 'Cancel move' },
    ],
  },
  parametrics,
  keyboardActions: {
    e: {
      appliesTo: (node) => node.type === 'fence-gate',
      run: (node) => toggleFenceGate(node.id as AnyNodeId),
    },
    // R flips the gate to swing to the fence's other side, as on a door.
    r: {
      appliesTo: (node) => node.type === 'fence-gate',
      run: (node) => flipFenceGate(node.id as AnyNodeId),
      verb: 'flip',
    },
  },
  extensions: {
    'pascal:editor/floorplan': {
      actionMenu: { actions: () => import('./actions') },
    } satisfies FloorplanNodeExtension<FenceFeatureNode>,
  },
}

export const fenceOpeningEditContribution: NodeEditContribution<
  typeof FenceGateNode | typeof FenceOpeningNode
> = {
  floorplanDependencies: fenceFeatureFloorplanDependencies,
  floorplanDependsOnSiblings: true,
  handles: fenceFeatureHandles,
  snapProfile: 'item',
  placement: {
    family: 'hosted-opening',
    placeOnHost,
    options: { hosts: ['fence'], vertical: 'bottom' },
  },
  affordanceHints: {
    move: [
      { key: 'Left click', label: 'Place on a fence' },
      { key: 'Esc', label: 'Cancel move' },
    ],
  },
  parametrics,
}
