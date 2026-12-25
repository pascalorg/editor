import type { DoorNode as DoorNodeType, RoofSegmentNode } from '@pascal-app/core'
import { doorSlots, doorWallOpening, useInteractive } from '@pascal-app/core'
import { NEW_DOOR_FRAME_THICKNESS } from '@pascal-app/core/building'
import type { JsonValue } from '@pascal-app/core/geometry'
import { openingFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { WallCompilerHooks } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { computeDoorFloorplanLevelData } from '../shared/opening-documentation'
import { buildRoofWallOpeningCut } from '../shared/roof-wall-opening-cut'
import { openingSeenFromOutside } from '../wall/exterior'
import { readScriptAsset } from '../wall/script-assets'
import { type ScriptSurface, scriptGeometry } from '../wall/script-geometry'
import { buildDoorFloorplan } from './floorplan'
import { doorMechanism } from './mechanism'
import { buildPlainDoorGeometry, resolveDoorGeometryDependenciesForNodes } from './plain-geometry'
import { DoorNode } from './schema'

export const doorRenderDefinition: NodeRenderDefinition<typeof DoorNode> & {
  kind: 'door'
  compiledGeometry: { wall: WallCompilerHooks }
} = {
  kind: 'door',
  extensions: { 'pascal:viewer': { family: 'openings' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['door'],
  schema: DoorNode,
  frame: openingFrame,
  wallOpening: doorWallOpening,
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
    duplicable: true,
    deletable: true,
    wallOpeningPlacement: true,
    // Doors also host on roof-segment wall faces (base walls under the
    // roof, gable ends). `buildCut` punches the opening into the
    // segment's wall brush; `dirtyHandledByOwnSystem` keeps the roof-merge
    // loop from consuming door dirty marks (DoorSystem owns them and
    // already cascades to the host via parentId).
    roofAccessory: {
      buildCut: (node, hostSegment) =>
        buildRoofWallOpeningCut(node as DoorNodeType, hostSegment as RoofSegmentNode),
      cutScope: 'wall',
      dirtyHandledByOwnSystem: true,
    },
    // `wallId` / `roofSegmentId` tie the door to its host and are
    // re-derived from the surface under the cursor when a preset is
    // placed. Host apps strip these at preset-save time via
    // `getHostRefFields(def)`.
    hostRefFields: ['wallId', 'roofSegmentId', 'roofFace'],
    // Panel / glass slots painted through the registry. The door system tags
    // each mesh with its `userData.slotId`; paint writes `node.slots`.
    slots: (node) => doorSlots(node as DoorNodeType),
    mechanism: doorMechanism,
  },
  rendersChildren: false,
  compiledGeometry: {
    wall: { readScriptAsset },
    createWorker: createGeometryWorker,
    dependencies: (node, ctx) => {
      const params = resolveDoorGeometryDependenciesForNodes(node, ctx.sceneNodes ?? {})
      const runtime = useInteractive.getState().doors[node.id]
      return {
        workerInputs: { ...params, ...runtime },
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
    paletteSection: 'structure',
    paletteOrder: 50,
  },
  mcp: {
    description: 'A door mounted on a wall, with type / dimensions / hardware options.',
  },
}
