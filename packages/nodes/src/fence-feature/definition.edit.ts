import {
  type AnyNodeId,
  type FenceFeatureNode,
  type FenceGateNode,
  type FenceOpeningNode,
  fenceFeatureData,
  fenceFeaturePlacementIssue,
  fenceWithFeatures,
  defaultI18n as i18n,
  type ParametricDescriptor,
  type PlacedDefinition,
} from '@pascal-app/core'

import type { FloorplanNodeExtension } from '@pascal-app/editor'

import type { NodeEditContribution } from '../definition-contributions'
import { fenceFeatureHandles } from './handles'
import { FenceFeatureEditor } from './inspector'
import { flipFenceGate, toggleFenceGate } from './interaction'
import { fenceGateToolOptions, fenceOpeningToolOptions } from './tool-options'

const issueMessage = (issue: NonNullable<ReturnType<typeof fenceFeaturePlacementIssue>>) =>
  issue === 'overlap'
    ? i18n._({
        id: 'node.fenceFeature.placement.overlap',
        message: 'That spot overlaps another gate or passage. Choose a clear section.',
      })
    : issue === 'end'
      ? i18n._({
          id: 'node.fenceFeature.placement.end',
          message: 'Move farther from the fence end or reduce the opening width.',
        })
      : i18n._({
          id: 'node.fenceFeature.placement.width',
          message: 'Opening width must be at least 0.35 m.',
        })

const fit: NonNullable<PlacedDefinition<FenceFeatureNode>['fit']> = (
  node,
  { host, at, side, nodes, turned },
) => {
  if (host.type !== 'fence' || !at) return { node }
  const next = {
    ...node,
    center: at.u,
    ...(node.type === 'fence-gate' && {
      swing: turned((side ? side === 'back' : node.swing === 'outward') ? Math.PI : 0)
        ? ('outward' as const)
        : ('inward' as const),
    }),
  }
  const fence = fenceWithFeatures(
    host,
    host.children.map((id) => nodes[id]),
  )
  const issue = fenceFeaturePlacementIssue(fence, fenceFeatureData(next))
  // Alt lets it overlap another, never run past its fence.
  return {
    node: next,
    ...(issue && { refused: { reason: issueMessage(issue), alt: issue === 'overlap' } }),
  }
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
  floorplanDependencies: (node: FenceFeatureNode) =>
    node.parentId ? [node.parentId as AnyNodeId] : [],
  floorplanDependsOnSiblings: true,
  handles: fenceFeatureHandles,
  snapProfile: 'item',
  placement: {
    fit,
    goesOn: [{ dim: 'curve', takes: 'passage' }],
  },
  affordanceHints: {
    move: [
      { key: 'Left click', label: 'Place on a fence' },
      { key: 'Esc', label: 'Cancel move' },
    ],
  },
  parametrics,
  toolOptions: fenceGateToolOptions,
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
  floorplanDependencies: (node: FenceFeatureNode) =>
    node.parentId ? [node.parentId as AnyNodeId] : [],
  floorplanDependsOnSiblings: true,
  handles: fenceFeatureHandles,
  snapProfile: 'item',
  placement: {
    fit,
    goesOn: [{ dim: 'curve', takes: 'passage' }],
  },
  affordanceHints: {
    move: [
      { key: 'Left click', label: 'Place on a fence' },
      { key: 'Esc', label: 'Cancel move' },
    ],
  },
  parametrics,
  toolOptions: fenceOpeningToolOptions,
}
