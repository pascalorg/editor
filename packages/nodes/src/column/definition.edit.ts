import type {
  ColumnNode as ColumnNodeType,
  CanonicalHandleDescriptor as HandleDescriptor,
} from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { withHostedChildren } from '../shared/hosted-resize'
import { rebuildScriptedSize } from '../shared/scripted-opening-handles'
import { columnEditPatch, isManagedColumn } from './edit-policy'
import { columnHostedPolicy } from './hosted-resize'
import { columnPaint } from './paint'
import { columnParametrics } from './parametrics'
import { columnPlaceOption, postBaseOption } from './post-options'
import { electedPostFoot, framingPostAt, framingPostToolChoices } from './post-placement'
import type { ColumnNode } from './schema'

const ROUND_CROSS_SECTIONS = new Set<ColumnNodeType['crossSection']>([
  'round',
  'octagonal',
  'sixteen-sided',
])

// Limits + offsets shared with the in-world arrows. Mirrors the floors
// the renderer clamps to (`Math.max(0.2, node.height)` etc.) so a drag
// can't push values past what the renderer will accept.
const SIDE_HANDLE_OFFSET = 0.18

const HEIGHT_HANDLE_OFFSET = 0.22

const BRACE_HANDLE_OFFSET = 0.3

const SPREAD_HANDLE_OFFSET = 0.22

const ROTATE_CORNER_OFFSET = 0.32

const ROTATE_RING_OFFSET = 0.04

const MIN_COLUMN_HEIGHT = 0.2

const MIN_COLUMN_WIDTH = 0.1

const MIN_COLUMN_DEPTH = 0.1

const MIN_COLUMN_RADIUS = 0.05

const MIN_BRACE_DIMENSION = 0.04

const MIN_BRACE_BOTTOM_SPREAD = 0.2

const MIN_BRACE_TOP_SPREAD = 0

function columnHeightHandle(): HandleDescriptor<ColumnNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    min: MIN_COLUMN_HEIGHT,
    currentValue: (n) => n.height,
    apply: (_n, newValue) => ({ height: newValue }),
    placement: {
      position: (n) => [0, n.height + HEIGHT_HANDLE_OFFSET, 0],
    },
  }
}

function columnRadiusHandle(): HandleDescriptor<ColumnNodeType> {
  return {
    kind: 'extent',
    field: 'radius',
    anchor: 'min',
    axis: 'x',
    min: MIN_COLUMN_RADIUS,
    currentValue: (n) => n.radius,
    apply: (n, newValue) => columnEditPatch(n, { radius: newValue }),
    placement: {
      position: (n) => [n.radius + SIDE_HANDLE_OFFSET, n.height / 2, 0],
    },
    // Guide ring traces the column's footprint at mid-height while the
    // user is hovering or dragging the radius arrow — clarifies which
    // edge the drag controls on round / octagonal / sixteen-sided shafts.
    decoration: {
      kind: 'ring',
      radius: (n) => n.radius + SIDE_HANDLE_OFFSET * 0.5,
      y: (n) => n.height / 2,
    },
  }
}

function columnAxisHandle(axis: 'x' | 'z'): HandleDescriptor<ColumnNodeType> {
  return {
    kind: 'extent',
    axis,
    anchor: 'center',
    min: axis === 'x' ? MIN_COLUMN_WIDTH : MIN_COLUMN_DEPTH,
    currentValue: (n) => (axis === 'x' ? n.width : n.depth),
    apply: (n, newValue) =>
      columnEditPatch(n, axis === 'x' ? { width: newValue } : { depth: newValue }),
    placement: {
      position: (n) => {
        const half = axis === 'x' ? n.width / 2 : n.depth / 2
        return axis === 'x'
          ? [half + SIDE_HANDLE_OFFSET, n.height / 2, 0]
          : [0, n.height / 2, half + SIDE_HANDLE_OFFSET]
      },
    },
  }
}

function columnUniformHandle(): HandleDescriptor<ColumnNodeType> {
  // Square columns keep width === depth. We anchor the arrow on the +X
  // side and write BOTH fields from the same delta.
  return {
    kind: 'extent',
    axis: 'x',
    anchor: 'center',
    min: MIN_COLUMN_WIDTH,
    currentValue: (n) => n.width,
    apply: (n, newValue) => columnEditPatch(n, { width: newValue, depth: newValue }),
    placement: {
      position: (n) => [n.width / 2 + SIDE_HANDLE_OFFSET, n.height / 2, 0],
    },
  }
}

// Bottom-spread arrow — sits just outside the right foot of the splay
// (a-frame / x-brace etc.), one beam-width above the floor plate so it
// clears the support legs. Drags symmetrically: anchor='center' so
// pointer Δ of d grows the full leg-to-leg distance by 2d, both legs
// moving ±d. Defaults mirror the renderer fall-throughs.
function columnBraceBottomSpreadHandle(): HandleDescriptor<ColumnNodeType> {
  return {
    kind: 'extent',
    axis: 'x',
    anchor: 'center',
    min: MIN_BRACE_BOTTOM_SPREAD,
    currentValue: (n) =>
      Math.max(MIN_BRACE_BOTTOM_SPREAD, n.braceBottomSpread ?? Math.max(n.width * 3, 1.2)),
    apply: (_n, newValue) => ({ braceBottomSpread: newValue }),
    placement: {
      position: (n) => {
        const spread = Math.max(
          MIN_BRACE_BOTTOM_SPREAD,
          n.braceBottomSpread ?? Math.max(n.width * 3, 1.2),
        )
        return [spread / 2 + SPREAD_HANDLE_OFFSET, 0.08, 0]
      },
    },
  }
}

// Top-spread arrow — at the right tip of the brace's top edge. Same
// symmetric anchor as the bottom spread. For a-frame this is the small
// "pinch" at the top; for y/v-frame and x-brace it's the wider opening.
function columnBraceTopSpreadHandle(): HandleDescriptor<ColumnNodeType> {
  return {
    kind: 'extent',
    axis: 'x',
    anchor: 'center',
    min: MIN_BRACE_TOP_SPREAD,
    currentValue: (n) => Math.max(MIN_BRACE_TOP_SPREAD, n.braceTopSpread ?? 0.12),
    apply: (_n, newValue) => ({ braceTopSpread: newValue }),
    placement: {
      position: (n) => {
        const spread = Math.max(MIN_BRACE_TOP_SPREAD, n.braceTopSpread ?? 0.12)
        return [spread / 2 + SPREAD_HANDLE_OFFSET, n.height + 0.08, 0]
      },
    },
  }
}

function columnBraceHandle(axis: 'x' | 'z'): HandleDescriptor<ColumnNodeType> {
  return {
    kind: 'extent',
    axis,
    anchor: 'center',
    min: MIN_BRACE_DIMENSION,
    currentValue: (n) => (axis === 'x' ? (n.braceWidth ?? n.width) : (n.braceDepth ?? n.depth)),
    apply: (_n, newValue) => (axis === 'x' ? { braceWidth: newValue } : { braceDepth: newValue }),
    placement: {
      position: (n) => {
        // Position outside any splay so the arrow clears the legs.
        const half =
          axis === 'x'
            ? Math.max(n.braceBottomSpread ?? 0, n.braceTopSpread ?? 0, n.braceWidth ?? n.width) / 2
            : (n.braceDepth ?? n.depth) / 2
        return axis === 'x'
          ? [half + BRACE_HANDLE_OFFSET, n.height / 2, 0]
          : [0, n.height / 2, half + BRACE_HANDLE_OFFSET]
      },
    },
  }
}

// Which supports surface bottom-spread / top-spread in the renderer. Phase
// 1 covers the simple two-leg / single-foot supports; x-brace / k-brace /
// tripod / trestle / portal-frame / box-frame will hook the same handles
// in a follow-up once we audit their leg geometry.
const STYLES_WITH_BOTTOM_SPREAD = new Set<ColumnNodeType['supportStyle']>(['a-frame'])

const STYLES_WITH_TOP_SPREAD = new Set<ColumnNodeType['supportStyle']>([
  'a-frame',
  'y-frame',
  'v-frame',
])

// Whole-column rotation gizmo — same pattern as the elevator. Curved
// two-headed arrow at the +X / +Z corner of the footprint, a guide ring
// at the corner-diagonal radius on hover/drag. `apply` negates the
// angular delta so dragging the cursor CCW around the column rotates
// the column CCW (cursor atan2 ticks opposite-handed from three.js Ry).

function columnHandles(node: ColumnNodeType): HandleDescriptor<ColumnNodeType>[] {
  if (node.source) {
    const declared = new Set(node.source.manifest.params.map((param) => param.id))
    const sizes: HandleDescriptor<ColumnNodeType>[] = []
    if (declared.has('height')) sizes.push(columnHeightHandle())
    if (declared.has('width')) sizes.push(columnAxisHandle('x'))
    if (declared.has('depth')) sizes.push(columnAxisHandle('z'))
    return [
      ...sizes.map((handle) => ({
        ...handle,
        commit: (initial: ColumnNodeType, patch: Partial<ColumnNodeType>) =>
          rebuildScriptedSize(initial, patch),
      })),
    ]
  }
  // 1. Height (universal).
  // 2. Footprint arrows depending on supportStyle + crossSection:
  //    - non-vertical supports → braceWidth + braceDepth (skips crossSection)
  //      plus per-style spread arrows at the splay endpoints.
  //    - round / octagonal / sixteen-sided → single radius arrow
  //    - square                            → uniform width+depth
  //    - rectangular                       → width + depth (independent)
  const handles: HandleDescriptor<ColumnNodeType>[] = []
  const managedByLeanTo = isManagedColumn(node)
  if (!managedByLeanTo) handles.push(columnHeightHandle())
  if (node.supportStyle !== 'vertical') {
    handles.push(columnBraceHandle('x'), columnBraceHandle('z'))
    if (STYLES_WITH_BOTTOM_SPREAD.has(node.supportStyle)) {
      handles.push(columnBraceBottomSpreadHandle())
    }
    if (STYLES_WITH_TOP_SPREAD.has(node.supportStyle)) {
      handles.push(columnBraceTopSpreadHandle())
    }
  } else if (managedByLeanTo) {
    // Lean-to sync owns the post's structural height and footprint. Keep
    // rotation user-owned so asymmetric styles such as K-braces can be flipped.
  } else if (ROUND_CROSS_SECTIONS.has(node.crossSection)) {
    handles.push(columnRadiusHandle())
  } else if (node.crossSection === 'square') {
    handles.push(columnUniformHandle())
  } else {
    handles.push(columnAxisHandle('x'), columnAxisHandle('z'))
  }
  return handles.map((handle) => withHostedChildren(handle, columnHostedPolicy))
}

export const columnEditContribution: NodeEditContribution<typeof ColumnNode> = {
  drawingSnap: 'point',
  placement: {
    family: 'place-on-surface',
    options: { surfaces: ['floor', 'item'], pose: 'vertical', parent: 'level', snapTo: ['axis'] },
    create: (node, nodes) => {
      const choices = framingPostToolChoices(node)
      if (!choices || !node.parentId) return { node }
      const { post } = framingPostAt({
        nodes,
        levelId: node.parentId,
        point: [node.position[0], node.position[2]],
        choices,
        foot: electedPostFoot(nodes, node.parentId),
      })
      return { node: { ...node, height: post.height } }
    },
  },
  snapProfile: 'item',
  facingIndicator: true,
  capabilities: {
    paint: columnPaint,
  },
  parametrics: columnParametrics,
  handles: columnHandles,
  preview: () => import('./renderer').then(({ ColumnPreview }) => ({ default: ColumnPreview })),
  // One family with the Post tool: a column, or a framing post that stands up to the beam over it.
  toolOptions: [columnPlaceOption, postBaseOption],
  floorplanDependsOnSiblings: true,
}
