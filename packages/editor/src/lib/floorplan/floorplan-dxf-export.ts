'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type ConstructionDrawingType,
  isNodeKindEnabled,
  nodeRegistry,
  useScene,
} from '@pascal-app/core'
import { type Zippable, zipSync } from 'fflate'
import useDrawingView from '../../store/use-drawing-view'
import { downloadProjectFile } from '../download-project-file'
import { DEFAULT_FLOORPLAN_ANNOTATION_VISIBILITY } from './annotation-visibility'
import { renderFloorplanGeometryToDxf } from './floorplan-dxf'
import {
  type FloorplanExportScope,
  floorplanExportInstalledPlugins,
  isFloorplanNodeInExportScope,
  resolveExportLevels,
} from './floorplan-export'
import { collectSheetGeometry } from './sheet-export'

// Zip entries carry a date; a fixed one keeps the same scene byte-identical.
const ZIP_EPOCH = new Date(1980, 0, 1)

const MODEL_ONLY = { ...DEFAULT_FLOORPLAN_ANNOTATION_VISIBILITY, automaticDimensions: false }

export type FloorplanDxfFile = { name: string; dxf: string; skippedImages: number }

/**
 * One drawing per level, bottom to top, in the building's own axes so the
 * levels line up when they are attached to each other.
 *
 * Collected like a sheet, not like the PDF: the on-screen plan draws walls
 * thicker than they are, and a DXF is measured.
 */
export function buildFloorplanDxfFiles(options: {
  nodes: Record<string, AnyNode>
  scope: FloorplanExportScope
  drawingType: ConstructionDrawingType
  /** `undefined` = legacy scene without install state: every loaded kind draws. */
  installedPlugins: readonly string[] | undefined
}): FloorplanDxfFile[] {
  const { nodes, scope, drawingType, installedPlugins } = options
  return resolveExportLevels(nodes).flatMap((level, index) => {
    const geometry = collectSheetGeometry({
      nodes,
      levelId: level.id,
      drawingType,
      annotationVisibility: MODEL_ONLY,
      accept: (node) =>
        isNodeKindEnabled(node.type, installedPlugins) &&
        isFloorplanNodeInExportScope(nodeRegistry.get(node.type), scope),
    })
    const entries = geometry.flatMap(({ id, type, model }) =>
      model ? [{ id, hostId: nodes[id]?.parentId ?? undefined, layer: type, model }] : [],
    )
    if (entries.length === 0) return []
    const label = level.label.replace(/[\\/:*?"<>|]+/g, '-').trim()
    return [{ name: `${index + 1} ${label}.dxf`, ...renderFloorplanGeometryToDxf(entries) }]
  })
}

/** Downloads a .dxf, or a .zip of them when the building has several levels. */
export async function exportFloorplanDxf(
  scope: FloorplanExportScope,
): Promise<{ skippedImages: number }> {
  const scene = useScene.getState()
  const drawingType = useDrawingView.getState().drawingType
  const files = buildFloorplanDxfFiles({
    nodes: scene.nodes as Record<AnyNodeId, AnyNode>,
    scope,
    drawingType,
    installedPlugins: floorplanExportInstalledPlugins(scene),
  })
  const [first] = files
  if (!first) throw new Error('There is nothing to draw on any level.')

  const date = new Date().toISOString().split('T')[0]
  const name = `${drawingType}_${scope}_${date}`
  if (files.length === 1) {
    await downloadProjectFile(new Blob([first.dxf], { type: 'image/vnd.dxf' }), `${name}.dxf`)
  } else {
    const encoder = new TextEncoder()
    const entries: Zippable = Object.fromEntries(
      files.map((file) => [file.name, encoder.encode(file.dxf)]),
    )
    const archive = zipSync(entries, { mtime: ZIP_EPOCH })
    await downloadProjectFile(new Blob([archive], { type: 'application/zip' }), `${name}-dxf.zip`)
  }
  return { skippedImages: files.reduce((sum, file) => sum + file.skippedImages, 0) }
}
