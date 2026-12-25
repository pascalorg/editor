import {
  type AnyNodeId,
  defaultI18n,
  evaluateSurface,
  getEffectiveCutterNode,
  getScaledDimensions,
  type ItemNode as ItemNodeType,
  placementSurface,
  resolveCutterHost,
  toggleMechanism,
} from '@pascal-app/core'

import { type FloorplanNodeExtension, useEditor } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { itemHasLights, itemMechanism, toggleItemLights } from '../shared/item-interactions'
import { restingFloorplanAffectedIds } from '../shared/resting-surface-plan'
import { buildItemContextualDimensions } from './floorplan'
import { itemPaint } from './paint'
import { itemParametrics } from './parametrics'
import { itemPlacementNotice } from './placement-notice'
import { ItemNode } from './schema'
import { flipWallItem } from './wall-flip'

function isWallMountedItem(node: ItemNodeType): boolean {
  if (node.surfaceBinding && ['a', 'b'].includes(node.surfaceBinding.feature)) return true
  const attachTo = node.asset.attachTo
  // Wall-like hosts: a wall, a roof segment's wall face, or a planar block face.
  return (
    (attachTo === 'wall' || attachTo === 'wall-side') &&
    Boolean(node.wallId || node.roofFace || node.blockFaceId)
  )
}

export const itemEditContribution: NodeEditContribution<typeof ItemNode> = {
  placement: {
    family: 'place-on-surface',
    options: {
      surfaces: ['floor', 'wall', 'ceiling', 'item', 'roof'],
      pose: 'normal',
      parent: 'host',
      snapTo: ['axis'],
      hungIn3d: 'wall',
    },
    ready: () => !!useEditor.getState().selectedItem,
    feature: (node) => (node.blockFaceId ? `face:${node.blockFaceId}` : undefined),
    surface: (node) =>
      node.asset.attachTo === 'wall' || node.asset.attachTo === 'wall-side'
        ? 'wall'
        : node.asset.attachTo === 'ceiling'
          ? 'ceiling'
          : undefined,
    validate: (node, nodes) =>
      itemPlacementNotice(node, { nodes })
        ? defaultI18n._(
            /* i18n */ {
              id: 'node.item.placement.blocked',
              message: 'This item blocks a doorway or does not fit its room.',
            },
          )
        : null,
    placedFields: (node, context) => {
      if (!context)
        return {
          asset: ItemNode.parse({
            ...node,
            asset: { ...node.asset, ...useEditor.getState().selectedItem },
          }).asset,
        }
      const binding = node.surfaceBinding
      if (!binding) return {}
      const host = context.nodes[binding.target]
      if (!host) return {}
      const normalY = evaluateSurface(
        host,
        binding.feature,
        binding.u,
        binding.v,
        (id) => context.nodes[id],
      ).axes[1][1]
      const surface =
        Math.abs(normalY) < 0.1 ? 'wall' : normalY < -0.9 ? 'ceiling' : placementSurface(host)
      return {
        side: binding.feature === 'b' ? 'back' : 'front',
        wallId: surface === 'wall' ? host.id : undefined,
      }
    },
  },
  snapProfile: 'item',
  facingIndicator: true,
  extensions: {
    'pascal:editor/floorplan': {
      contextualDimensions: buildItemContextualDimensions,
      actionMenu: { actions: () => import('../shared/item-interaction-actions') },
    } satisfies FloorplanNodeExtension<ItemNodeType>,
  },
  capabilities: {
    paint: itemPaint,
  },
  handles: (node) =>
    (node.surfaceBinding && ['a', 'b'].includes(node.surfaceBinding.feature)) ||
    isWallMountedItem(node)
      ? [
          {
            kind: 'angle',
            axis: 'angular',
            shape: 'rotate',
            rotationPlane: 'node-normal',
            placement: {
              position: (value) => {
                const size = getScaledDimensions(value)
                return [size[0] / 2 + 0.32, size[1] / 2, 0]
              },
            },
            apply: (initial, delta) =>
              initial.surfaceBinding
                ? { surfaceRotation: (initial.surfaceRotation ?? 0) + delta }
                : {
                    rotation: [
                      initial.rotation[0],
                      initial.rotation[1],
                      initial.rotation[2] + delta,
                    ],
                  },
          },
        ]
      : [],
  parametrics: itemParametrics,
  preview: () =>
    import('./renderer').then(({ SurfaceItemPreview }) => ({ default: SurfaceItemPreview })),
  floorplanAffectedIds: (args) => {
    const ids = [...restingFloorplanAffectedIds(args)]
    for (const node of [args.node, getEffectiveCutterNode(args.node)]) {
      if (node.type !== 'item') continue
      for (const cutter of node.source?.manifest.cutters ?? []) {
        const host = resolveCutterHost(
          node,
          cutter.host === 'mounted' ? 'cutout' : `cut:${cutter.host}`,
          args.nodes,
        )
        if (host) ids.push(host.id)
      }
    }
    return ids
  },
  placementNotice: itemPlacementNotice,
  keyboardActions: {
    // R flips a wall-mounted item to the wall's other face; T then does
    // nothing. Spinning it flat on the wall stays on its rotate handle.
    r: {
      appliesTo: (node) => isWallMountedItem(node as ItemNodeType),
      run: (node) => flipWallItem(node.id as AnyNodeId),
      verb: 'flip',
    },
    e: {
      appliesTo: (node) => itemMechanism.has(node) || itemHasLights(node),
      // Same as the action bar: mechanisms when the item has them, otherwise its light.
      run: (node) =>
        itemMechanism.has(node) ? toggleMechanism(itemMechanism, node) : toggleItemLights(node),
    },
  },
}
