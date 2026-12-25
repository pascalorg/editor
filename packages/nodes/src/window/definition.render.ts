import type {
  AnyNodeId,
  RoofSegmentNode,
  SceneApi,
  WindowNode as WindowNodeType,
} from '@pascal-app/core'
import { useInteractive, windowSlots } from '@pascal-app/core'
import { NEW_WINDOW_FRAME_THICKNESS, strayCornerClears } from '@pascal-app/core/building'
import type { JsonValue } from '@pascal-app/core/geometry'
import { openingFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { WallCompilerHooks } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { computeWindowFloorplanLevelData } from '../shared/opening-documentation'
import { buildRoofWallOpeningCut } from '../shared/roof-wall-opening-cut'
import { openingSeenFromOutside } from '../wall/exterior'
import { readScriptAsset } from '../wall/script-assets'
import { type ScriptSurface, scriptGeometry } from '../wall/script-geometry'
import { buildWindowFloorplan } from './floorplan'
import { windowMechanism } from './mechanism'
import {
  buildPlainWindowGeometry,
  resolveWindowGeometryDependenciesForNodes,
} from './plain-geometry'
import { WindowNode } from './schema'

export function resolveWindowHandlePortalTarget(
  window: WindowNodeType,
  scene: Pick<SceneApi, 'get'>,
): AnyNodeId | null {
  const parentId = window.parentId as AnyNodeId | null
  if (!parentId) return null
  const grandparentId = (scene.get(parentId) as { parentId?: AnyNodeId | null } | undefined)
    ?.parentId
  if (!grandparentId) return null
  if (window.dormerId !== parentId) return grandparentId
  return (
    (scene.get(grandparentId) as { parentId?: AnyNodeId | null } | undefined)?.parentId ??
    grandparentId
  )
}

export const windowRenderDefinition: NodeRenderDefinition<typeof WindowNode> & {
  kind: 'window'
  compiledGeometry: { wall: WallCompilerHooks }
} = {
  kind: 'window',
  extensions: { 'pascal:viewer': { family: 'openings' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['window'],
  schema: WindowNode,
  frame: openingFrame,
  reconcileUpdate: (next, nodes) =>
    Object.entries(strayCornerClears(nodes, next.id)).map(([id, data]) => ({
      id: id as AnyNodeId,
      data,
    })),
  category: 'structure',
  // Same schema-driven defaults trick as door: parse a stub, strip
  // id/type. Window also has many fields with zod `.default()` set.
  defaults: () => {
    const stub = WindowNode.parse({
      id: 'window_default' as never,
      type: 'window',
      frameThickness: NEW_WINDOW_FRAME_THICKNESS,
      casingFaceA: true,
      casingFaceB: true,
    })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    movable: { axes: ['x'], gridSnap: true },
    reveal: { phase: 'openings', style: 'cut' },
    exterior: openingSeenFromOutside,
    revealOnEdit: ['position', 'width', 'height', 'openingShape', 'windowType'],

    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
    wallOpeningPlacement: true,
    // Windows also host on roof-segment wall faces (base walls under the
    // roof, gable ends) — same wiring as door; see the door capability
    // for why `dirtyHandledByOwnSystem` is required.
    roofAccessory: {
      buildCut: (node, hostSegment) =>
        buildRoofWallOpeningCut(node as WindowNodeType, hostSegment as RoofSegmentNode),
      cutScope: 'wall',
      dirtyHandledByOwnSystem: true,
    },
    // `wallId` / `roofSegmentId` / `dormerId` are re-derived from the surface under
    // the cursor at preset placement time — see door for the pattern.
    hostRefFields: ['wallId', 'roofSegmentId', 'roofFace', 'dormerId', 'dormerFace'],
    // Frame / glass slots painted through the registry. The window system tags
    // each mesh with its `userData.slotId`; paint writes `node.slots`.
    slots: () => windowSlots(),
    mechanism: windowMechanism,
  },
  rendersChildren: false,
  compiledGeometry: {
    wall: { readScriptAsset },
    createWorker: createGeometryWorker,
    dependencies: (node, ctx) => {
      const params = resolveWindowGeometryDependenciesForNodes(node, ctx.sceneNodes ?? {})
      const runtime = useInteractive.getState().windows[node.id]
      return {
        workerInputs: { ...params, ...runtime },
        dependencyIds: [
          node.parentId,
          node.corner?.partnerId,
          node.corner && ctx.sceneNodes?.[node.corner.partnerId]?.parentId,
        ].filter(Boolean),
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
        : buildPlainWindowGeometry({
            ...input,
            deps: (input.deps as { workerInputs: JsonValue }).workerInputs,
          }),
  },
  system: { module: () => import('./system'), priority: 2 },
  // Stage C: floor-plan polygon. ctx.parent gives the wall for direction
  // + thickness — same shape as door.
  floorplan: buildWindowFloorplan,
  computeFloorplanLevelData: computeWindowFloorplanLevelData,
  presentation: {
    label: 'Window',
    description: 'A window cut into a wall. Animated open/close for opening windows.',
    icon: { kind: 'url', src: '/icons/window.webp' },
    paletteSection: 'structure',
    paletteOrder: 60,
  },
  mcp: {
    description: 'A window mounted on a wall, with type / dimensions / opening options.',
  },
}
