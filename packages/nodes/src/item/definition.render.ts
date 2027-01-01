import { coreDefinitions, type ItemNode as ItemNodeType, itemCuts } from '@pascal-app/core'
import { itemFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { itemLighting, itemMechanism } from '../shared/item-interactions'
import { itemBatchable } from '../shared/node-batch/batchable'
import { authoredItemFaceHost } from './authored-face-host'
import { isItemExteriorGlazing } from './exterior-glazing'
import { buildItemFloorplan } from './floorplan'
import { itemFurnishes } from './furnishes'
import { itemFurniture } from './furniture'
import { itemInteractBounds } from './interact-bounds'
import { itemLabels } from './labels'
import { ItemNode } from './schema'
import { itemVehicle } from './vehicle'
import { itemLoadSphere, itemTiers } from './visual-tiers'

export const itemRenderDefinition: NodeRenderDefinition<typeof ItemNode> & { kind: 'item' } = {
  kind: 'item',
  compiledAsset: {
    eligible: (node) =>
      !node.metadata?.isTransient &&
      !node.transversal &&
      (!node.source ||
        (Boolean(node.source.manifest.lods) &&
          !node.source.manifest.lights.length &&
          !node.source.manifest.animations.length &&
          !node.source.manifest.cutout &&
          !node.source.manifest.collider)) &&
      !node.asset.interactive &&
      !node.asset.attachTo &&
      !node.wallId &&
      !node.roofSegmentId &&
      !node.blockFaceId &&
      !node.children.length,
    // The revisioned source URL and corrective transform identify the authored model variant.
    key: (node, ctx) =>
      JSON.stringify([
        node.asset.src,
        node.asset.offset,
        node.asset.rotation,
        node.asset.scale,
        // One model reads as interior glass in a cabinet and as opening glass in a facade.
        isItemExteriorGlazing(node),
        Object.entries(node.slots ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([slot, ref]) => [
            slot,
            ref,
            ref.startsWith('scene:') ? ctx.materials?.[ref.slice(6) as never] : undefined,
          ]),
      ]),
    scale: (node) => node.scale,
    tiers: itemTiers,
    loadSphere: itemLoadSphere,
    load: async (node, ctx) => (await import('./renderer')).loadCompiledItem(node, ctx),
  },
  extensions: {
    'pascal:viewer': {
      family: 'items',
      rainShelter: 'model',
      thingLabels: itemLabels,
      furniture: itemFurniture,
      solidMeshes: true,
      vehicle: itemVehicle,
      interactBounds: itemInteractBounds,
    } satisfies ViewerContribution,
  },
  schemaVersion: FAMILY_VERSIONS['item'],
  schema: ItemNode,
  frame: itemFrame,

  category: 'furnish',
  surfaceRole: 'furnishing',
  // Defaults shape is cast: the schema requires a fully-typed `asset`
  // field, but in practice items are always created from the catalog
  // (the asset is supplied at placement time). `createNode` re-parses
  // through the schema, so any missing zod defaults fill at runtime.
  defaults: () =>
    ({
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      children: [],
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      asset: {
        id: 'placeholder',
        category: 'misc',
        name: 'Item',
        thumbnail: '',
        src: 'asset://placeholder',
        dimensions: [1, 1, 1],
        source: 'library',
      },
    }) as unknown as Omit<ItemNodeType, 'id' | 'type'>,
  capabilities: {
    ...coreDefinitions['item'],
    furnishes: itemFurnishes,
    reveal: { phase: 'furnishing', style: 'drop', height: 0.3 },
    revealOnEdit: ['scale'],
    batchable: itemBatchable,
    selectable: { hitVolume: 'bbox' },
    movable: { axes: ['x', 'y', 'z'], gridSnap: true },
    rotatable: { axes: ['y'] },
    // Authored objects host ceiling items on their undersides; catalog items do not.
    faceHost: authoredItemFaceHost,
    surfaces: {
      top: {
        height: (node) => {
          const item = node as ItemNodeType
          return (item.asset.surface?.height ?? item.asset.dimensions[1]) * item.scale[1]
        },
      },
    },
    deletable: true,
    mechanism: itemMechanism,
    lighting: itemLighting,
    cuts: itemCuts,
  },
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  system: {
    module: () => import('./system'),
    // Same priority as the legacy ItemSystem.
    priority: 2,
  },
  // Stage C: floor-plan polygon. ctx.resolve walks the parent chain
  // (wall / nested item / level) to compute the world-space transform.
  floorplan: buildItemFloorplan,
  presentation: {
    label: 'Item',
    description: 'A catalog-backed item (furniture, fixtures, decorations).',
    icon: { kind: 'url', src: '/icons/item.webp' },
    ask: {
      noun: 'item',
      first: ['Swap for something similar', 'Put it against the wall', 'Remove it'],
      next: ['Turn it 90°', 'Make it bigger', 'Change its colour', 'Add another one'],
    },
    paletteSection: 'furnish',
    paletteOrder: 10,
  },
  mcp: {
    description:
      'A catalog-backed item with asset reference, transforms, and optional attachTo for wall/ceiling mounting.',
  },
}
