import type { WallNode as WallNodeType } from '@pascal-app/core'
import { isNativeWall, TUNING } from '@pascal-app/core'
import { wallOpeningRoom } from '@pascal-app/core/building'

import {
  DRAFTING_SURFACE_EXTENSION_KEY,
  DRAWING_OUTLINE_EXTENSION_KEY,
  type DraftingSurfaceExtension,
  type DrawingOutlineExtension,
  type FloorplanNodeExtension,
  getWallDrawVariant,
  type NodePanelModel,
  PANEL_MODEL_EXTENSION,
  selectedWallDimensions,
  useEditor,
  type WallDrawVariant,
} from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { buildWallContextualDimensions } from './contextual-dimensions'
import { curtainCellTarget } from './curtain-fields'
import { planDrawnWalls, wallDraftLook } from './draw-plan'
import { wallFloorplanSiblingOverrides } from './floorplan-overrides'
import { wallHandles } from './handles'
import { wallPaint } from './paint'
import {
  type WallReferenceValue,
  wallAssemblyMultiControls,
  wallReferenceModel,
} from './panel-model'
import { wallParametrics } from './parametrics'
import type { WallNode } from './schema'
import { WALL_SPLIT_MAX_CUTS } from './split-preview'
import { setWallSplitCuts } from './split-session'
import { useWallSplit } from './split-store'

/**
 * Wall — the Phase 3 stress test of the registry-driven node model.
 *
 * Stage A: registered (capabilities, relations, parametrics, presentation).
 * Stage B: deferred — wall geometry depends on level-batch miter data that
 *   doesn't fit the generic `(node, ctx) => Group` shape without `ctx.
 *   levelData?.miters`. See plan's "GeometryContext" extension note.
 *   `renderer` + `system` keep wrap-exporting legacy WallRenderer +
 *   WallSystem + WallCutout.
 * Stage C: `def.floorplan` builder produces the mitered plan footprint
 *   polygon from shared floor-plan level data, with `ctx.siblings` as the
 *   direct-caller fallback.
 *   floorplan-panel.tsx's `wallPolygons` short-circuits to [] when
 *   wall is registered.
 */
const SPLIT_CUT_COUNTS = Array.from({ length: WALL_SPLIT_MAX_CUTS }, (_, index) =>
  String(index + 1),
)

/** Show a tool hint only while the wall tool draws this Rooms variant. */
const whenWallVariant = (variant: WallDrawVariant) => ({
  subscribe: (onChange: () => void) => useEditor.subscribe(onChange),
  value: () => getWallDrawVariant() === variant,
})

export const wallEditContribution: NodeEditContribution<typeof WallNode> = {
  drawingSnap: 'segment',
  pointSnap: {
    own: {
      endpoint: TUNING.wall.corner,
      midpoint: TUNING.wall.middle,
      intersection: TUNING.wall.crossing,
      wall: TUNING.wall.join,
    },
  },
  snapProfile: 'structural',
  extensions: {
    [PANEL_MODEL_EXTENSION]: {
      multiControls: ({ selection, nodes }) => {
        const reference = wallReferenceModel(selection, nodes)
        return [
          {
            id: 'wall-reference',
            kind: 'segmented',
            section: 'Dimensions',
            label: 'Reference',
            options: reference.options,
            value: reference.value,
            onChange: (value) => reference.apply(value as WallReferenceValue),
          },
          ...wallAssemblyMultiControls(selection),
        ]
      },
    } satisfies NodePanelModel<WallNodeType>,
    [DRAFTING_SURFACE_EXTENSION_KEY]: {
      kind: 'wall',
      classifyFace: (node, localNormal) => {
        if (!isNativeWall(node)) return null
        const dx = node.end[0] - node.start[0]
        const dz = node.end[1] - node.start[1]
        const length = Math.hypot(dx, dz)
        if (length <= 1e-9) return { face: 'unknown' }
        const sideDot = localNormal[0] * (-dz / length) + localNormal[2] * (dx / length)
        if (Math.abs(localNormal[1]) > 0.7) return { face: 'top' }
        if (Math.abs(localNormal[1]) < 0.25 && Math.abs(sideDot) > 0.7) {
          return { face: 'side', side: sideDot >= 0 ? 'front' : 'back' }
        }
        return { face: 'end' }
      },
    } satisfies DraftingSurfaceExtension,
    [DRAWING_OUTLINE_EXTENSION_KEY]: {
      outlines: [{ source: 'rectangle' }, { source: 'polygon' }, { source: 'line' }],
      joins: true,
      tab: 'angle',
    } satisfies DrawingOutlineExtension,
    'pascal:editor/floorplan': {
      data: { role: 'host' },
      reshapeLayers: { split: () => import('./split-floorplan-layer') },
      contextualDimensions: buildWallContextualDimensions,
      planHitSelectsNode: true,
      selectionDimensions: ({ node, nodes, faces }) => selectedWallDimensions(nodes, node, faces),
      actionMenu: {
        actions: () => import('./actions'),
      },
    } satisfies FloorplanNodeExtension<WallNode>,
  },
  capabilities: {
    // Paint dispatch for the interior / exterior side split. The
    // editor's selection-manager routes paint hover / click /
    // preview through this entry rather than carrying a kind-name
    // arm.
    paint: wallPaint,
    openingRoom: wallOpeningRoom,
  },
  parametrics: wallParametrics,
  subTarget: curtainCellTarget,
  // Its height arrow comes from `intent.top`; its push arrows are the room handles'.
  handles: (node, scene) => wallHandles(node, scene),
  placement: {
    family: 'draw-along-path',
    options: { ends: 'free', vertical: false, closable: true, single: true },
    create: planDrawnWalls,
    placedFields: (node, context) => wallDraftLook(node, context ?? { nodes: {} }),
  },
  preview: () => import('./preview'),
  affordanceTools: {
    split: () => import('./split-tool'),
  },
  floorplanDependsOnSiblings: true,
  floorplanSiblingOverrides: wallFloorplanSiblingOverrides,
  // The gesture row follows the Rooms variant picked in the Build panel (the
  // HUD header names it); the variant itself is never cycled from here.
  toolHints: [
    {
      key: 'Left click',
      label: 'Set one corner, then the opposite',
      visible: whenWallVariant('rectangle'),
    },
    {
      key: 'Left click',
      label: 'Add a corner · click the first to close',
      visible: whenWallVariant('polygon'),
    },
    { key: 'Left click', label: 'Set wall start / end', visible: whenWallVariant('walls') },
  ],
  // The split session (`split-session.ts`) is the wall's own reshape; the HUD
  // shows these while it runs. The snapping chip comes from the scope.
  affordanceHints: {
    split: [
      { key: 'Left click', label: 'Split at the marks, again for the next cut' },
      {
        key: 'Scroll',
        label: 'Cuts',
        chip: {
          subscribe: (onChange) => useWallSplit.subscribe(onChange),
          value: () => String(useWallSplit.getState().draft?.cuts ?? 1),
          cycle: () => {
            const cuts = useWallSplit.getState().draft?.cuts ?? 1
            setWallSplitCuts(cuts >= WALL_SPLIT_MAX_CUTS ? 1 : cuts + 1)
          },
          labels: Object.fromEntries(
            SPLIT_CUT_COUNTS.map((count) => [
              count,
              count === '1' ? 'Cuts: 1' : `Cuts: ${count}, even`,
            ]),
          ),
          icons: Object.fromEntries(SPLIT_CUT_COUNTS.map((count) => [count, 'lucide:scissors'])),
          tooltip: 'Number of cuts — scroll or click to change',
        },
      },
      {
        key: 'Alt',
        label: 'Free placement',
        // Several cuts are evenly spaced, so there is nothing to place freely.
        visible: {
          subscribe: (onChange) => useWallSplit.subscribe(onChange),
          value: () => (useWallSplit.getState().draft?.cuts ?? 1) === 1,
        },
      },
      { key: 'Esc', label: 'Done' },
    ],
  },
}
