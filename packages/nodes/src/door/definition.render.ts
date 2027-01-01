import {
  type AnyNodeId,
  coreDefinitions,
  type DoorNode as DoorNodeType,
  doorWallOpening,
  getWallThickness,
  isNativeDoor,
  isNativeWall,
  useInteractive,
  worldPoses,
} from '@pascal-app/core'
import { NEW_DOOR_FRAME_THICKNESS } from '@pascal-app/core/building'
import type { JsonValue } from '@pascal-app/core/geometry'
import { openingFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution, WallCompilerHooks } from '@pascal-app/viewer'
import { normalizeDoorNodeForRender } from '@pascal-app/viewer/geometry'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { computeDoorFloorplanLevelData } from '../shared/opening-documentation'
import { openingShape } from '../shared/opening-template'
import { roofAccessoryCuts } from '../shared/roof-accessory-cuts'
import { openingSeenFromOutside } from '../wall/exterior'
import { readScriptAsset } from '../wall/script-assets'
import { type ScriptSurface, scriptGeometry } from '../wall/script-geometry'
import { buildDoorFloorplan } from './floorplan'
import { doorGarage } from './garage'
import { doorInteractBounds } from './interact-bounds'
import { doorMechanism } from './mechanism'
import {
  buildPlainDoorGeometry,
  doorMaterialSlots,
  resolveDoorGeometryDependenciesForNodes,
} from './plain-geometry'
import { DoorNode } from './schema'

/**
 * What a door draws (verify_scene geometryBudget, uncalibrated and report-only): a scripted one its
 * compiled meshes and lights; a modelled one its frame and leaf, plus glazed segments and handle.
 */
function doorPerfCost(node: DoorNodeType) {
  const manifest = node.source?.manifest
  if (manifest) {
    return {
      drawsEstimate: manifest.stats?.meshes ?? (manifest.parts.length || 1),
      lights: manifest.lights.length,
      shadowLights: manifest.lights.filter((light) => light.shadows === true).length,
      waterSurfaces: 0,
    }
  }
  const drawsEstimate =
    2 + (node.segments.some((segment) => segment.type === 'glass') ? 1 : 0) + (node.handle ? 1 : 0)
  return { drawsEstimate, lights: 0, shadowLights: 0, waterSurfaces: 0 }
}

// A native door translated along a straight wall cannot change contacts
// outside this strip. Cover the entire wall (including both cuts) and the
// full sweep of the leaf on either side, even while its mechanism moves.
const walkCollisionStrip: NonNullable<
  NodeRenderDefinition<typeof DoorNode>['walkCollisionStrip']
> = (door, previous, nodes) => {
  if (
    !isNativeDoor(door) ||
    door.source ||
    door.width <= 0 ||
    door.frameThickness < 0 ||
    door.rotation[0] ||
    door.rotation[2] ||
    Math.abs(Math.sin(door.rotation[1])) > 1e-6 ||
    !door.parentId ||
    door.parentId !== door.wallId ||
    door.roofSegmentId ||
    !Array.isArray(previous) ||
    previous.length !== 3 ||
    previous[1] !== door.position[1] ||
    previous[2] !== door.position[2] ||
    door.position[2] !== 0
  )
    return
  const wall = nodes[door.parentId as AnyNodeId]
  if (!isNativeWall(wall) || wall.curveOffset) return
  let pose
  try {
    pose = worldPoses(nodes, { explicitParents: true }).pose(wall.id)
  } catch {
    // Cyclic or excessively deep hosts must still schedule the normal rebuild.
    return
  }
  if (!pose || Math.abs(pose.axes[2][1]) > 1e-6) return
  const [x, , z] = pose.position
  const [nx, , nz] = pose.axes[2]
  const trim = Math.max(
    ...[wall.skirting, wall.crown, wall.chairRail].map((t) => Math.abs(t?.proud ?? 0)),
  )
  const depth = Math.abs(getWallThickness(wall)) + trim + door.width + 0.05
  return { host: wall.id, x, z, nx, nz, depth }
}

export const doorRenderDefinition: NodeRenderDefinition<typeof DoorNode> & {
  kind: 'door'
  compiledGeometry: { wall: WallCompilerHooks }
} = {
  kind: 'door',
  extensions: {
    'pascal:viewer': {
      family: 'openings',
      opens: true,
      garage: doorGarage,
      interactBounds: doorInteractBounds,
    } satisfies ViewerContribution,
  },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['door'],
  schema: DoorNode,
  perfCost: doorPerfCost,
  frame: openingFrame,
  wallOpening: doorWallOpening,
  walkCollisionStrip,
  category: 'structure',
  surfaceRole: 'joinery',
  // Leverage the schema's zod `.default()` annotations to compute the
  // full default shape — door has 40+ fields, listing them inline would
  // duplicate the schema. Parse a minimal stub, drop id/type, return rest.
  defaults: () => {
    const stub = DoorNode.parse({
      id: 'door_default' as never,
      type: 'door',
      frameThickness: NEW_DOOR_FRAME_THICKNESS,
      casingFaceA: true,
      casingFaceB: true,
    })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['door'],
    reveal: { phase: 'openings', style: 'cut' },
    exterior: openingSeenFromOutside,
    revealOnEdit: [
      'position',
      'width',
      'height',
      'sidelightLeft',
      'sidelightRight',
      'transomHeight',
      'operator',
      'operatorHeight',
      'mounting',
      'openingShape',
      'openingKind',
      'doorType',
    ],

    selectable: { hitVolume: 'bbox' },
    movable: { axes: ['x'], gridSnap: true },
    deletable: true,
    wallOpeningPlacement: true,
    cuts: roofAccessoryCuts,
    roofAccessory: { dirtyHandledByOwnSystem: true },
    // Panel / glass slots painted through the registry. The door system tags
    // each mesh with its `userData.slotId`; paint writes `node.slots`.
    mechanism: doorMechanism,
  },
  rendersChildren: false,
  compiledGeometry: {
    wall: {
      readScriptAsset,
      openingTemplate: (node) =>
        isNativeDoor(node)
          ? {
              shape: openingShape(node),
              slots: doorMaterialSlots(normalizeDoorNodeForRender(node)),
            }
          : undefined,
    },
    pure: true,
    createWorker: createGeometryWorker,
    dependencies: (node, ctx) => {
      const params = resolveDoorGeometryDependenciesForNodes(node, ctx.sceneNodes ?? {})
      const runtime = useInteractive.getState().doors[node.id]
      return {
        workerInputs: { ...params, ...runtime },
        onWall: isNativeWall(ctx.parent),
        dependencyIds: [node.parentId].filter(Boolean),
      } as unknown as JsonValue
    },
    build: (input) =>
      (input.deps as unknown as { workerInputs: { scripts?: ScriptSurface[] } }).workerInputs
        .scripts
        ? scriptGeometry(
            input,
            (input.deps as unknown as { workerInputs: { scripts: ScriptSurface[] } }).workerInputs
              .scripts,
          )
        : buildPlainDoorGeometry({
            ...input,
            deps: (input.deps as { workerInputs: JsonValue }).workerInputs,
          }),
  },
  system: { module: () => import('./system'), priority: 2 },
  // Stage C: floor-plan polygon. Needs ctx.parent (the wall) to compute
  // direction + perpendicular for the cutout footprint.
  floorplan: buildDoorFloorplan,
  computeFloorplanLevelData: computeDoorFloorplanLevelData,
  presentation: {
    label: 'Door',
    description: 'A door cut into a wall. Animated open/close state.',
    icon: { kind: 'url', src: '/icons/door.webp' },
    ask: {
      noun: 'door',
      first: ['Flip the swing', 'Make it a sliding door', 'Widen it to 90 cm'],
      next: [
        'Make it wider',
        'Move it along the wall',
        'Change the colour',
        'Add a window beside it',
      ],
    },
    paletteSection: 'structure',
    paletteOrder: 50,
  },
  mcp: {
    description: 'A door mounted on a wall, with type / dimensions / hardware options.',
  },
}
