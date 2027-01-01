import type { AnyNodeId, SceneApi, WindowNode as WindowNodeType } from '@pascal-app/core'
import { coreDefinitions, isNativeWall, isNativeWindow, useInteractive } from '@pascal-app/core'
import { NEW_WINDOW_FRAME_THICKNESS, strayCornerClears } from '@pascal-app/core/building'
import type { JsonValue } from '@pascal-app/core/geometry'
import { openingFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution, WallCompilerHooks } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { computeWindowFloorplanLevelData } from '../shared/opening-documentation'
import { openingShape } from '../shared/opening-template'
import { roofAccessoryCuts } from '../shared/roof-accessory-cuts'
import { openingSeenFromOutside } from '../wall/exterior'
import { readScriptAsset } from '../wall/script-assets'
import { type ScriptSurface, scriptGeometry } from '../wall/script-geometry'
import { buildWindowFloorplan } from './floorplan'
import { windowInteractBounds } from './interact-bounds'
import { windowMechanism } from './mechanism'
import {
  buildPlainWindowGeometry,
  resolveWindowGeometryDependenciesForNodes,
  windowMaterialSlots,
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

/**
 * What a window draws (verify_scene geometryBudget, uncalibrated and report-only): a scripted one
 * its compiled meshes and lights; a framed one its frame and glass, plus sill, shutters and the
 * handle of an opening sash. A bare opening draws nothing of its own.
 */
function windowPerfCost(node: WindowNodeType) {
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
    node.openingKind === 'opening'
      ? 0
      : (node.windowType === 'louver' ? 1 : 2) +
        (node.sill ? 1 : 0) +
        (node.shutters && node.shutters !== 'none' ? 1 : 0) +
        (node.windowType !== 'fixed' && node.windowType !== 'louver' && node.windowHandle !== false
          ? 1
          : 0)
  return { drawsEstimate, lights: 0, shadowLights: 0, waterSurfaces: 0 }
}

export const windowRenderDefinition: NodeRenderDefinition<typeof WindowNode> & {
  kind: 'window'
  compiledGeometry: { wall: WallCompilerHooks }
} = {
  kind: 'window',
  extensions: {
    'pascal:viewer': {
      family: 'openings',
      opens: true,
      interactBounds: windowInteractBounds,
    } satisfies ViewerContribution,
  },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['window'],
  schema: WindowNode,
  perfCost: windowPerfCost,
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
    ...coreDefinitions['window'],
    movable: { axes: ['x'], gridSnap: true },
    reveal: { phase: 'openings', style: 'cut' },
    exterior: openingSeenFromOutside,
    revealOnEdit: ['position', 'width', 'height', 'openingShape', 'windowType'],

    selectable: { hitVolume: 'bbox' },
    deletable: true,
    wallOpeningPlacement: true,
    cuts: roofAccessoryCuts,
    roofAccessory: { dirtyHandledByOwnSystem: true },
    // Frame / glass slots painted through the registry. The window system tags
    // each mesh with its `userData.slotId`; paint writes `node.slots`.
    mechanism: windowMechanism,
  },
  rendersChildren: false,
  compiledGeometry: {
    wall: {
      readScriptAsset,
      openingTemplate: (node) =>
        isNativeWindow(node)
          ? { shape: openingShape(node), slots: windowMaterialSlots(node) }
          : undefined,
    },
    pure: true,
    createWorker: createGeometryWorker,
    dependencies: (node, ctx) => {
      const params = resolveWindowGeometryDependenciesForNodes(node, ctx.sceneNodes ?? {})
      const runtime = useInteractive.getState().windows[node.id]
      return {
        workerInputs: { ...params, ...runtime },
        onWall: isNativeWall(ctx.parent),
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
    ask: {
      noun: 'window',
      first: ['Make it wider', 'Add a matching window', 'Change the frame colour'],
      next: [
        'Make it taller',
        'Move it 30 cm along the wall',
        'Change the sill height',
        'Add a matching window',
      ],
    },
    paletteSection: 'structure',
    paletteOrder: 60,
  },
  mcp: {
    description: 'A window mounted on a wall, with type / dimensions / opening options.',
  },
}
