import {
  ColumnNode as ColumnNodeSchema,
  type ColumnNode as ColumnNodeType,
  coreDefinitions,
  NEW_COLUMN_SLOTS,
  storedPlacementFrame,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { columnBatchable } from '../shared/node-batch/batchable'
import { columnGeometry } from '../shared/structural-geometry'
import { isManagedColumn } from './edit-policy'
import { buildColumnFloorplan, computeColumnFloorplanLevelData } from './floorplan'
import { ColumnNode } from './schema'
import { columnSurfaceProvider } from './surface'

export const columnRenderDefinition: NodeRenderDefinition<typeof ColumnNode> & { kind: 'column' } =
  {
    kind: 'column',
    intent: { plan: true },
    extensions: { 'pascal:viewer': { family: 'structure' } },
    elementBase: true,
    schemaVersion: FAMILY_VERSIONS['column'],
    schema: ColumnNode,
    frame: storedPlacementFrame,
    compiledGeometry: { ...columnGeometry, createWorker: createGeometryWorker },
    system: {
      module: async () => {
        const { inspectionSystem } = await import('../shared/part-inspection')
        return {
          default: inspectionSystem('column', {
            baseHeight: { part: 'base', axis: 'y' },
            baseWidthScale: { part: 'base', axis: 'x' },
            baseDepthScale: { part: 'base', axis: 'z' },
            capitalHeight: { part: 'capital', axis: 'y' },
            capitalWidthScale: { part: 'capital', axis: 'x' },
            capitalDepthScale: { part: 'capital', axis: 'z' },
            height: { part: 'all', axis: 'y' },
            width: { part: 'shaft', axis: 'x' },
            radius: { part: 'shaft', axis: 'x' },
            depth: { part: 'shaft', axis: 'z' },
            braceWidth: { part: 'frame', axis: 'x' },
            braceDepth: { part: 'frame', axis: 'z' },
          }),
        }
      },
      consumesDirty: false,
    },
    category: 'structure',
    surfaceRole: 'wall',
    defaults: () => {
      const stub = ColumnNodeSchema.parse({ id: 'column_default' as never, type: 'column' })
      const { id: _id, type: _type, ...rest } = stub
      return { ...rest, slots: { ...NEW_COLUMN_SLOTS } }
    },
    capabilities: {
      ...coreDefinitions['column'],
      reveal: { phase: 'structure', style: 'drop', height: 4 },
      revealOnEdit: ['height', 'radius', 'width', 'depth', 'crossSection', 'shaftProfile', 'style'],
      batchable: columnBatchable,
      surfacePlacement: 'floor-only',
      selectable: { hitVolume: 'bbox' },
      surfaces: {
        top: { height: (node) => (node as ColumnNodeType).height },
        hosting: columnSurfaceProvider,
      },
      deletable: true,
      // Generic 3D translate-on-XZ via `MoveRegistryNodeTool` (grid snap + the
      // mode-driven snapping the overhaul standardised). 2D move keeps using
      // `floorplanMoveTarget`, which wins the 2D move dispatch.
      movable: {
        override: ({ node }) =>
          isManagedColumn(node as ColumnNodeType) ? { axes: [], gridSnap: false } : null,
        axes: ['x', 'z'],
        gridSnap: true,
      },
    },
    renderer: {
      kind: 'parametric',
      module: () => import('./renderer'),
    },
    floorplanLevelDataAnnotations: ['structural-grid'],
    computeFloorplanLevelData: computeColumnFloorplanLevelData,
    floorplan: buildColumnFloorplan,
    presentation: {
      label: 'Column',
      description: 'A parametric column with configurable cross-section, base, and capital.',
      icon: { kind: 'url', src: '/icons/column.webp' },
      paletteSection: 'structure',
      paletteOrder: 70,
    },
    mcp: {
      description: 'A parametric column placed on a slab or level.',
    },
  }
