import {
  continuousWallCuts,
  coreDefinitions,
  DEFAULT_WALL_THICKNESS,
  getWallBaseElevationForNodes,
  getWallTopLineForNodes,
  hiddenWallPointerEventsHeld,
  highestWallTop,
  isNativeWall,
  isRailingWall,
  resolveWallExteriorSide,
  type WallNode as WallNodeType,
  wallDraftFields,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { wallFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution, WallCompilerHooks } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { readScriptAsset } from '../wall/script-assets'
import { wallSeenFromOutside } from './exterior'
import { buildWallFloorplan, computeWallFloorplanLevelData } from './floorplan'
import { wallTopIntent } from './intent'
import { getWallMaterialsResolver, subscribeWallMaterialsResolver } from './materials-resolver'
import {
  matchWallMeasurementFeature,
  resolveWallMeasurementFeature,
  wallMeasurementFeatures,
} from './measurement'
import {
  buildPlainWallGeometry,
  resolveLevelSolution,
  resolveWallGeometryDependenciesForNodes,
  type WallGeometryDeps,
} from './plain-geometry'
import { extractWallSelectionRay, wallPointerEventsSuppressed } from './pointer-transparency'
import { wallQuickMeasurement } from './quick-measurement'
import { WallNode } from './schema'
import { createWallRayHitClassifier } from './selection-hit-owner'

export const wallRenderDefinition: NodeRenderDefinition<typeof WallNode> & {
  kind: 'wall'
  compiledGeometry: { wall: WallCompilerHooks }
} = {
  kind: 'wall',
  intent: { top: wallTopIntent },
  extensions: {
    'pascal:viewer': {
      family: 'walls',
      albedoSide: (node) => {
        if (!isNativeWall(node)) return undefined
        const side = resolveWallExteriorSide(node)
        return side ? -side : 0
      },
    } satisfies ViewerContribution,
  },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['wall'],
  schema: WallNode,
  // Uncalibrated, report-only (verify_scene geometryBudget): a standard wall is its faces and its
  // cap; a curtain wall its frame, glazing and spandrels; a railing its posts, infill and cap.
  perfCost: (node) => ({
    drawsEstimate: node.wallType === 'curtain' || isRailingWall(node) ? 3 : 2,
    lights: 0,
    shadowLights: 0,
    waterSurfaces: 0,
  }),
  frame: wallFrame,
  category: 'structure',
  surfaceRole: 'wall',
  defaults: () => ({
    ...wallDraftFields(),
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    children: [],
    start: [0, 0],
    end: [3, 0],
    frontSide: 'unknown',
    backSide: 'unknown',
  }),
  capabilities: {
    ...coreDefinitions['wall'],
    cuts: continuousWallCuts,
    reveal: { phase: 'structure', style: 'rise' },
    exterior: wallSeenFromOutside,
    revealLayout: { line: (node) => (isNativeWall(node) ? [node.start, node.end] : null) },
    revealOnEdit: [
      'start',
      'end',
      'curveOffset',
      'height',
      'thickness',
      'wallType',
      'curtainWall',
      'railing',
    ],
    movable: { axes: ['x', 'z'], gridSnap: true },
    selectable: { hitVolume: 'bbox' },
    // Front + back faces host items (paintings, shelves, switches).
    surfaces: {
      renderOpeningContent: (node) => !isRailingWall(node),
      hosting: false,
      top: {
        height: (node, { nodes }) => {
          const wall = node as WallNodeType
          return (
            getWallBaseElevationForNodes(wall, nodes) +
            highestWallTop(getWallTopLineForNodes(wall, nodes))
          )
        },
      },
      sides: { faces: 'all' },
    },
    deletable: true,
    // Declared paintable slots with their default appearance — the same
    // `{ slotId, label, default }` contract every other paintable kind exposes.
    // Paint still writes the legacy inline fields for base faces via
    // `wallPaint`; migrating those fully into `node.slots` is a later step.
    // F2 layers stack from the front face (or the exterior with
    // `face: 'exterior'`); `thickness` holds their sum.
    assembly: {
      reference: 'front',
      measure: 'normal',
      body: (node) => (node as WallNodeType).thickness ?? DEFAULT_WALL_THICKNESS,
    },
  },
  relations: {
    hosts: ['door', 'window', 'item', 'lean-to-extension'],
    affectsSpatial: ['slab', 'ceiling', 'zone'],
    linkedBy: 'endpoint-match',
    cascadeDelete: 'descendants',
  },
  compiledGeometry: {
    wall: {
      readScriptAsset,
      reuseCut: (wall, inputs) => {
        const deps = inputs as WallGeometryDeps
        return (
          wall.wallType !== 'curtain' &&
          !isRailingWall(wall) &&
          !wall.fillToTerrain &&
          !!deps.children?.length &&
          deps.children.every((child) => child.type === 'door' || child.type === 'window')
        )
      },
      getWallMaterialsResolver,
      subscribeWallMaterialsResolver,
      resolveLevelSolution,
      suppress: (id: string, event: unknown, root: object, mode: string) =>
        wallPointerEventsSuppressed({
          wallHidden: true,
          hoverHighlightMode: mode,
          hiddenWallHoldActive: hiddenWallPointerEventsHeld(),
          selectionRay: extractWallSelectionRay(event, root, createWallRayHitClassifier(id)),
        }),
    },
    pure: true,
    supportsBand: true,
    createWorker: createGeometryWorker,
    dependencies: (node, ctx) => {
      const nodes = ctx.sceneNodes ?? {}
      const inputs = resolveWallGeometryDependenciesForNodes(
        node,
        nodes,
        (ctx.extensions?.['pascal:wallRevision'] as object | undefined) ?? nodes,
      )
      const dependencyIds = [
        ...node.children,
        ...(inputs.floors ?? []).map((f) => f.id),
        ...(inputs.zones ?? []).map((z) => z.id),
      ]
      if (inputs.support?.electedSlabId) dependencyIds.push(inputs.support.electedSlabId as never)
      return { workerInputs: inputs, dependencyIds } as unknown as JsonValue
    },
    build: (input) =>
      buildPlainWallGeometry({
        ...input,
        deps: (input.deps as { workerInputs: JsonValue }).workerInputs,
      }),
  },
  measurement: {
    features: (node, ctx) => wallMeasurementFeatures(node, ctx.sceneNodes ?? {}),
    quickMeasure: (node, ctx) => wallQuickMeasurement(node, ctx.sceneNodes ?? {}),
    match: (node, ctx, point, maxDistance) =>
      matchWallMeasurementFeature(node, point, maxDistance, ctx.sceneNodes ?? {}),
    resolve: (node, ctx, reference) =>
      resolveWallMeasurementFeature(node, reference, ctx.sceneNodes ?? {}),
  },
  // Stage C: floor-plan rendering. Precomputes the level miter graph once
  // per render pass, then the builder reads its own junctions by wall id.
  computeFloorplanLevelData: computeWallFloorplanLevelData,
  floorplan: buildWallFloorplan,
  presentation: {
    label: 'Wall',
    description:
      'A straight or curved wall segment. Hosts doors, windows, lean-to extensions, and wall-mounted items.',
    icon: { kind: 'url', src: '/icons/wall.webp' },
    ask: {
      noun: 'wall',
      first: ['Add a window here', 'Change the finish on this side', 'Move it 50 cm'],
      next: ['Add a door here', 'Paint this wall', 'Hang something on it', 'Make it thicker'],
    },
    paletteSection: 'structure',
    paletteOrder: 10,
  },
  mcp: {
    description:
      'A wall defined by endpoints and optional curve sagitta. wallType selects standard, curtain or railing. curtainWall configures construction, framing, grids, glazing, spandrels, and zero-based panel overrides. Thickness is frame depth for curtain walls. A railing is an open guard (railing: style, postSpacing, postSize, infillSize, infillGap, bottomClearance, cap) that closes rooms like a wall; its height is its own (36 in by default), its thickness its posts, and a door on it is a gap in the guard.',
  },
}
