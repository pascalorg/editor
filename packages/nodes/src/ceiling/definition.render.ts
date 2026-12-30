import {
  CEILING_RIBS_ROLE,
  CEILING_RIBS_SLOT_DEFAULT,
  CEILING_SLOT_DEFAULT_COLOR,
  type CeilingNode as CeilingNodeType,
  coreDefinitions,
  resolveCeilingHeight,
  resolveMaterial,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import { ceilingFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import { resolveSurfaceColor, type useViewer, type ViewerContribution } from '@pascal-app/viewer'
import {
  CEILING_FRAME_MESH,
  CEILING_MEDALLION_MESH,
  collectCeilingHoles,
  resolveCeilingGeometryDependencies,
} from '@pascal-app/viewer/geometry'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { surfaceBatchable } from '../shared/node-batch/batchable'
import { polygonMeasurementFeatures } from '../shared/polygon-measurement'
import { ceilingGeometry } from '../shared/structural-geometry'
import { buildCeilingFloorplan } from './floorplan'
import {
  ceilingColorFromRef,
  ceilingOrnamentMaterial,
  getCeilingMaterials,
  resolveCeilingFinish,
  resolveCeilingOrnamentFinish,
} from './materials'
import { ceilingRainPlate } from './rain-plate'
import { CeilingNode } from './schema'
import { ceilingSolidPlate } from './solid-plate'

export const ceilingRenderDefinition: NodeRenderDefinition<typeof CeilingNode> & {
  kind: 'ceiling'
} = {
  kind: 'ceiling',
  extensions: {
    'pascal:viewer': {
      family: 'roofs',
      rainShelter: ceilingRainPlate,
      solidPlate: ceilingSolidPlate,
    } satisfies ViewerContribution,
  },
  schemaVersion: FAMILY_VERSIONS['ceiling'],
  schema: CeilingNode,
  // Uncalibrated, report-only (verify_scene geometryBudget): the underside, a medallion, a frame, the ribs.
  perfCost: (node) => ({
    drawsEstimate:
      1 +
      (node.medallion ? 1 : 0) +
      (node.frame ? 1 : 0) +
      (node.vault?.kind === 'barrel' && node.vault.ribs ? 1 : 0),
    lights: 0,
    shadowLights: 0,
    waterSurfaces: 0,
  }),
  frame: ceilingFrame,
  compiledGeometry: {
    ...ceilingGeometry,
    pure: true,
    createWorker: createGeometryWorker,
    material: (node, slot, ctx) => {
      const state = ctx.extensions?.['pascal:viewer'] as ReturnType<typeof useViewer.getState>
      if (slot.slotId === 'ceiling-grid') {
        const color = state.ceilingGrids?.get(node.id)
          ? '#ffffff'
          : state.textures
            ? (ceilingColorFromRef(node.slots?.surface, ctx.materials) ??
              ceilingColorFromRef(node.materialPreset, ctx.materials) ??
              (node.material ? resolveMaterial(node.material).color : CEILING_SLOT_DEFAULT_COLOR))
            : resolveSurfaceColor('ceiling', state.colorPreset, state.sceneTheme)
        return getCeilingMaterials(color, state.shading).topMaterial
      }
      if (!state.textures || slot.slotId === 'ceiling-cap') return undefined
      if (slot.slotId === CEILING_MEDALLION_MESH || slot.slotId === CEILING_FRAME_MESH)
        return ceilingOrnamentMaterial(slot.materialRef, node, ctx.materials, state.shading)
      if (slot.slotId === CEILING_RIBS_ROLE)
        return (
          resolveCeilingOrnamentFinish(slot.materialRef, ctx.materials, state.shading) ??
          resolveCeilingOrnamentFinish(CEILING_RIBS_SLOT_DEFAULT, ctx.materials, state.shading) ??
          undefined
        )
      const finish = (value: Parameters<typeof resolveCeilingFinish>[0]) =>
        resolveCeilingFinish(value, ctx.materials, state.shading)
      return (
        finish(slot.materialRef ?? slot.material ?? slot.presetRef) ??
        finish(node.slots?.surface) ??
        finish(node.materialPreset) ??
        finish(node.material) ??
        getCeilingMaterials(CEILING_SLOT_DEFAULT_COLOR, state.shading).bottomMaterial
      )
    },
    dependencies: (node, ctx) => {
      const nodes = ctx.sceneNodes ?? {}
      const deps = resolveCeilingGeometryDependencies(node, nodes, collectCeilingHoles(node, nodes))
      const state = ctx.extensions?.['pascal:viewer'] as
        | ReturnType<typeof useViewer.getState>
        | undefined
      deps.grid = state?.ceilingGrids?.has(node.id)
      if (state?.showCeilingTops)
        deps.capColor =
          ceilingColorFromRef(node.slots?.surface, ctx.materials) ??
          ceilingColorFromRef(node.materialPreset, ctx.materials) ??
          (node.material ? resolveMaterial(node.material).color : CEILING_SLOT_DEFAULT_COLOR)
      return {
        workerInputs: deps,
        dependencyIds: [...node.children, ...(node.zoneId ? [node.zoneId] : [])],
      } as unknown as JsonValue
    },
  },
  category: 'structure',
  surfaceRole: 'ceiling',
  // Height-less on purpose: a new ceiling follows the level top until the
  // user gives it an explicit custom height.
  defaults: () => ({
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    children: [],
    polygon: [],
    holes: [],
    holeMetadata: [],
    autoFromWalls: false,
  }),
  capabilities: {
    ...coreDefinitions['ceiling'],
    movable: { axes: ['x', 'z'], gridSnap: true },
    reveal: { phase: 'roof', style: 'settle', height: 0.08 },
    revealOnEdit: ['polygon', 'holes', 'height', 'vault'],
    batchable: surfaceBatchable,
    selectable: { hitVolume: 'bbox' },
    surfaces: {
      hosting: false,
      top: {
        height: (n, { nodes }) => resolveCeilingHeight(n as CeilingNodeType, nodes),
      },
    },
    paintedRegions: (node, side) =>
      side === 'ceiling' ? ((node as CeilingNodeType).regions ?? []) : null,
    deletable: true,
    // Unified slot model: a paintable underside, and the ribs of a barrel vault, each with a
    // declared default, painted through the registry `capabilities.paint` dispatch.
  },
  relations: {
    hosts: ['item', 'procedural-item'],
    cascadeDelete: 'descendants',
  },
  measurement: {
    features: (node, ctx) =>
      polygonMeasurementFeatures({
        featurePrefix: 'ceiling',
        height: resolveCeilingHeight(node, ctx.sceneNodes ?? {}),
        label: 'Ceiling',
        polygon: node.polygon,
      }),
  },
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  system: {
    module: () => import('./system'),
    priority: 4,
  },
  floorplan: buildCeilingFloorplan,
  presentation: {
    label: 'Ceiling',
    description: 'A polygon-bounded ceiling surface that hosts ceiling-mounted items.',
    icon: { kind: 'url', src: '/icons/ceiling.webp' },
    paletteSection: 'structure',
    paletteOrder: 40,
  },
  mcp: {
    description:
      'A polygon-bounded ceiling with optional cutout holes; vault curves it into a barrel vault (with ribs) or a coved perimeter.',
  },
}
