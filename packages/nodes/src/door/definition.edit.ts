import type {
  AnyNodeId,
  DoorNode as DoorNodeType,
  CanonicalHandleDescriptor as HandleDescriptor,
  WallNode,
} from '@pascal-app/core'

import {
  clampRectToRoofWallFace,
  doorPositionForFacing,
  getDoorHeadroom,
  getDoorOpeningSize,
  getRoofSegmentWallFace,
  railingOpeningFields,
} from '@pascal-app/core'
import {
  clampDoorToWall,
  DOOR_STYLE_LABELS,
  DOOR_STYLES,
  DOOR_TYPE_SIZES,
  doorStandsUnderWallTop,
  doorStyleLook,
  doorTypeFields,
  findWallChildOverlap,
  placedDoorFace,
} from '@pascal-app/core/building'
import type { FloorplanNodeExtension } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { curtainOpeningResizeMax } from '../shared/curtain-opening-limits'
import { buildDoorFloorplanSchedule } from '../shared/opening-documentation'
import { publishOpeningResizeGuides } from '../shared/opening-guides-runtime'
import { createOpeningPropertyPreview } from '../shared/opening-property-preview'
import { openingPropertyPreviewHost } from '../shared/opening-property-preview-host'
import { readRoofFaceHeightMax, readRoofFaceWidthMax } from '../shared/roof-opening-host'
import { scriptedOpeningHandles } from '../shared/scripted-opening-handles'
import { readHostWallCeiling, readHostWallCeilingMaxWidth } from '../shared/wall-opening-ceiling'
import { wallFloorplanSiblingOverrides } from '../wall/floorplan-overrides'
import { buildDoorContextualDimensions } from './contextual-dimensions'
import { scaleHandleHeight } from './door-math'
import { flipDoor } from './flip'
import { doorPaint } from './paint'
import { doorParametrics } from './parametrics'
import type { DoorNode } from './schema'
import { placementSwing } from './swing'
import { doorTypeOptions } from './type-options'

const SIDE_HANDLE_OFFSET = 0.24

const HEIGHT_HANDLE_OFFSET = 0.24

const MIN_DOOR_HEIGHT = 0.5

const MIN_DOOR_WIDTH = 0.3

/**
 * How far a handle may take a door whose leaves carry parts over its cutout (an operator box, or
 * on the wall face the leaves lapping the head and their rail), from `current` toward `max`: up
 * to where those parts would pass its wall's top, as the panel holds them. Found by halving, the
 * door's envelope only growing with the value. Any other door, or one already past the top, keeps
 * `max`, as before.
 */
function underWallTopMax(
  door: DoorNodeType,
  scene: { get: (id: AnyNodeId) => unknown; nodes: () => Record<AnyNodeId, unknown> },
  current: number,
  max: number,
  patch: (value: number) => Partial<DoorNodeType>,
): number {
  const wall = scene.get((door.wallId || door.parentId) as AnyNodeId) as WallNode | undefined
  if (wall?.type !== 'wall' || door.source || !(max > current)) return max
  if (getDoorHeadroom({ ...door, transomHeight: 0 }) === door.height) return max
  const nodes = scene.nodes() as Parameters<typeof doorStandsUnderWallTop>[2]
  const fits = (value: number) => doorStandsUnderWallTop(wall, { ...door, ...patch(value) }, nodes)
  if (!fits(current) || fits(max)) return max
  let [lo, hi] = [current, max]
  while (hi - lo > 1e-4) {
    const mid = (lo + hi) / 2
    if (fits(mid)) lo = mid
    else hi = mid
  }
  return lo
}

function readWallLength(door: DoorNodeType, scene: { get: (id: AnyNodeId) => unknown }): number {
  const hostId = door.wallId || door.parentId
  if (!hostId) return Number.POSITIVE_INFINITY
  const wall = scene.get(hostId as AnyNodeId) as WallNode | undefined
  if (wall?.type !== 'wall' || !wall.start || !wall.end) return Number.POSITIVE_INFINITY
  return Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
}

// Width arrow on the door-local +X (right) or -X (left) side. Drag grows
// the door from the anchored OPPOSITE edge; the door's wall-local center
// re-centers so the anchored edge stays put.
function doorWidthHandle(side: 'left' | 'right'): HandleDescriptor<DoorNodeType> {
  const sign = side === 'right' ? 1 : -1
  const widthPatch = (initial: DoorNodeType, newWidth: number) => {
    // Anchored edge stays fixed in wall-local coords. Door rotation is
    // applied by the inner ride group (the renderer mounts a nested
    // <group> at the door's pose), so the apply math here is in
    // door-local coords AND the patch.position must be in wall-local
    // coords. We compute the anchored wall-local point from the
    // initial node, then derive the new wall-local center from it.
    const rotY = initial.rotation[1]
    const armX = Math.cos(rotY)
    const armZ = -Math.sin(rotY)
    const anchorX = initial.position[0] - sign * (initial.width / 2) * armX
    const anchorZ = initial.position[2] - sign * (initial.width / 2) * armZ
    const newCenterX = anchorX + sign * (newWidth / 2) * armX
    const newCenterZ = anchorZ + sign * (newWidth / 2) * armZ
    return {
      width: newWidth,
      position: [newCenterX, initial.position[1], newCenterZ] as DoorNodeType['position'],
    }
  }
  return {
    kind: 'extent',
    axis: 'x',
    gridSnap: true,
    // 'min' = -X edge anchored (right arrow grows the +X edge outward).
    // 'max' = +X edge anchored (left arrow grows the -X edge outward).
    anchor: side === 'right' ? 'min' : 'max',
    min: MIN_DOOR_WIDTH,
    max: (n, scene) => {
      // Roof-hosted doors clamp against the face profile.
      const roofMax = readRoofFaceWidthMax(n, scene, sign)
      if (roofMax !== null) return Math.max(MIN_DOOR_WIDTH, roofMax)
      const curtainMax = curtainOpeningResizeMax(n, scene.nodes(), 'x', sign)
      if (curtainMax !== undefined) return curtainMax
      const lengthMax = readWallLength(n, scene) - (getDoorOpeningSize(n).width - n.width)
      // rotation[1] = π flips the door, so its visual right edge moves toward lower wall-local S.
      const growSign = sign * Math.cos(n.rotation[1]) > 0 ? 1 : -1
      const fixedEdgeS = n.position[0] - (growSign * n.width) / 2
      const topY = n.position[1] - n.height / 2 + getDoorOpeningSize(n).height
      const max = Math.max(
        MIN_DOOR_WIDTH,
        readHostWallCeilingMaxWidth(
          n.wallId || n.parentId,
          scene,
          fixedEdgeS,
          growSign,
          topY,
          lengthMax,
          n,
        ),
      )
      return underWallTopMax(n, scene, n.width, max, (width) => widthPatch(n, width))
    },
    currentValue: (n) => n.width,
    onDrag: (node) => publishOpeningResizeGuides(node, false),
    apply: (initial, newWidth) => widthPatch(initial, newWidth),
    placement: {
      // door-local: +X axis lives along door's own X. Inner ride group
      // applies door.rotation, so we sit purely on door-local +X / -X.
      position: (n) => [
        -getDoorOpeningSize(n).leafOffsetX +
          sign * (getDoorOpeningSize(n).width / 2 + SIDE_HANDLE_OFFSET),
        0,
        0,
      ],
      rotationY: () => (side === 'right' ? 0 : Math.PI),
    },
    portal: 'grandparent',
  }
}

function doorHeightHandle(): HandleDescriptor<DoorNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    gridSnap: true,
    anchor: 'min', // bottom anchored at wall-local Y = position[1] - height/2
    min: MIN_DOOR_HEIGHT,
    max: (n, scene) => {
      const roofMax = readRoofFaceHeightMax(n, scene, 1)
      if (roofMax !== null) return Math.max(MIN_DOOR_HEIGHT, roofMax)
      const curtainMax = curtainOpeningResizeMax(n, scene.nodes(), 'y', 1)
      if (curtainMax !== undefined) return curtainMax
      const bottom = n.position[1] - n.height / 2
      const max = Math.max(
        MIN_DOOR_HEIGHT,
        readHostWallCeiling(n.wallId || n.parentId, scene, n) -
          bottom -
          (getDoorOpeningSize(n).height - n.height),
      )
      return underWallTopMax(n, scene, n.height, max, (height) => ({
        height,
        position: [n.position[0], bottom + height / 2, n.position[2]],
      }))
    },
    currentValue: (n) => n.height,
    onDrag: (node) => publishOpeningResizeGuides(node, true),
    apply: (initial, newHeight) => {
      const bottom = initial.position[1] - initial.height / 2
      // Scale the handle so it tracks the door instead of staying glued to a
      // fixed floor height (shared with the panel's Height slider).
      return {
        height: newHeight,
        position: [initial.position[0], bottom + newHeight / 2, initial.position[2]],
        handleHeight: scaleHandleHeight(initial.handleHeight, initial.height, newHeight),
      }
    },
    placement: {
      position: (n) => [0, getDoorOpeningSize(n).height - n.height / 2 + HEIGHT_HANDLE_OFFSET, 0],
    },
    portal: 'grandparent',
  }
}

function doorRadiusHandle(index: 0 | 1): HandleDescriptor<DoorNodeType> {
  const sign = index === 0 ? -1 : 1
  return {
    kind: 'extent',
    shape: 'radius',
    axis: 'x',
    planProjection: 'omit',
    placement: { position: () => [0, 0, 0] },
    corner: [sign, 1],
    width: (node) => node.width,
    height: (node) => node.height,
    currentValue: (node) =>
      node.openingRadiusMode === 'individual'
        ? (node.openingTopRadii[index] ?? 0)
        : node.cornerRadius,
    max: (node) => Math.min(node.width / 2, node.height),
    apply: (node, radius, _scene, modifiers) => {
      if (!modifiers?.shiftKey) {
        return { openingShape: 'rounded', openingRadiusMode: 'all', cornerRadius: radius }
      }
      const radii =
        node.openingRadiusMode === 'individual'
          ? [...node.openingTopRadii]
          : [node.cornerRadius, node.cornerRadius]
      radii[index] = radius
      return {
        openingShape: 'rounded',
        openingRadiusMode: 'individual',
        openingTopRadii: radii as [number, number],
      }
    },
    createPreview: (node) =>
      createOpeningPropertyPreview<DoorNodeType>(node.id, openingPropertyPreviewHost),
    visible: (node) => node.openingShape !== 'arch',
    portal: 'grandparent',
  }
}

const doorHandles: HandleDescriptor<DoorNodeType>[] = [
  doorWidthHandle('left'),
  doorWidthHandle('right'),
  doorHeightHandle(),
  doorRadiusHandle(0),
  doorRadiusHandle(1),
]

export const doorEditContribution: NodeEditContribution<typeof DoorNode> = {
  snapProfile: 'item',
  facingIndicator: true,
  extensions: {
    'pascal:editor/floorplan': {
      data: { role: 'opening', sill: false, minWidth: 0.5, minHeight: 1, scaleHandleHeight },
      contextualDimensions: buildDoorContextualDimensions,
      schedule: buildDoorFloorplanSchedule,
      // Swap hinge / swing side from the action bar, in 2D and 3D.
      actionMenu: { actions: () => import('./actions') },
    } satisfies FloorplanNodeExtension<DoorNodeType>,
  },
  capabilities: {
    paint: doorPaint,
  },
  parametrics: doorParametrics,
  handles: (node) =>
    node.source ? scriptedOpeningHandles(node, doorWidthHandle, doorHeightHandle) : doorHandles,
  preview: () => import('./preview'),
  floorplanDependsOnSiblings: true,
  // Opening symbols position from `ctx.parent` (the host wall); merge the
  // walls' live drag overrides so the symbol tracks a wall / group drag in
  // realtime instead of jumping on commit.
  floorplanSiblingOverrides: wallFloorplanSiblingOverrides,
  placement: {
    family: 'hosted-opening',
    options: { hosts: ['wall', 'roof'], vertical: 'bottom' },
    choices: [
      {
        key: 'O',
        field: 'doorType',
        labels: doorTypeOptions.map((option) => option.label),
        patches: doorTypeOptions.map(({ value }) => ({
          ...doorTypeFields(value),
          ...DOOR_TYPE_SIZES[value],
        })),
      },
      {
        key: 'L',
        labels: DOOR_STYLES.map((style) => DOOR_STYLE_LABELS[style]),
        patches: DOOR_STYLES.map(doorStyleLook),
      },
    ],
    placedFields: (node, context) => {
      const host = context?.host
      if (!host) return {}
      const requested = context?.side ?? 'front'
      const hovered = context?.flipped ? (requested === 'front' ? 'back' : 'front') : requested
      const facing = host.type === 'wall' ? placedDoorFace(host, hovered) : hovered
      const side = context?.moving
        ? requested
        : context?.flipped
          ? facing === 'front'
            ? 'back'
            : 'front'
          : facing
      return {
        ...(host.type === 'wall' && host.wallType === 'railing' ? railingOpeningFields(host) : {}),
        side,
        rotation: [0, side === 'front' ? 0 : Math.PI, 0],
        position: doorPositionForFacing({ ...node, position: context?.point ?? node.position }, [
          0,
          side === 'front' ? 0 : Math.PI,
          0,
        ]),
        swingDirection: context?.moving
          ? node.swingDirection
          : placementSwing(node, side === 'front' ? 0 : Math.PI, hovered),
      }
    },
    clamp: (node, host, position, nodes, feature) => {
      if (host.type === 'roof-segment' && feature) {
        const result = clampRectToRoofWallFace(
          getRoofSegmentWallFace(host, feature as NonNullable<DoorNodeType['roofFace']>),
          position[0],
          position[1],
          node.width,
          node.height,
        )
        return { position: result ? [result.u, result.v, 0] : position, valid: !!result }
      }
      if (host.type !== 'wall') return { position, valid: false }
      const result = clampDoorToWall(host, position[0], node.width, node.height, node, nodes)
      const size = getDoorOpeningSize(node)
      return {
        position: [result.clampedX, result.clampedY, 0],
        patch: result.transomHeight === undefined ? {} : { transomHeight: result.transomHeight },
        valid:
          result.fits &&
          !findWallChildOverlap(
            host.id,
            nodes,
            result.clampedX - size.leafOffsetX * Math.cos(node.rotation[1]),
            result.clampedY,
            size.width,
            size.height,
            node.id,
            { ...node, position: [result.clampedX, result.clampedY, 0] },
          ),
      }
    },
  },
  drafting: { surfaceQuery: true },
  // R flips the door to the wall's other face (an opening never turns
  // freely); a sidelit door's centre shifts with its facing.
  keyboardActions: {
    r: {
      appliesTo: (node) => node.type === 'door',
      run: (node) => flipDoor(node.id as AnyNodeId),
      verb: 'flip',
    },
  },
}
