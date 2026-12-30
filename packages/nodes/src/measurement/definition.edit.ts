import { measurementReferenceNodeIds } from '@pascal-app/core'

import {
  DRAWING_PICK_EXTENSION_KEY,
  type DrawingPickExtension,
  type FloorplanNodeExtension,
  type MeasurementDraft,
} from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { measurementMoveVertexAffordance } from './floorplan-affordance'
import { CanvasMeasurementPreview, MeasurementPreview } from './preview'
import { measurementOptions, measurementRecipe } from './recipe'
import type { MeasurementNode } from './schema'

export const measurementEditContribution: NodeEditContribution<typeof MeasurementNode> = {
  snapProfile: 'structural',
  floorplanDependencies: (node) => measurementReferenceNodeIds(node.measurement),
  extensions: {
    [DRAWING_PICK_EXTENSION_KEY]: {
      normalize: measurementOptions,
      recipe: measurementRecipe,
      Preview: MeasurementPreview,
      CanvasPreview: CanvasMeasurementPreview,
    } satisfies DrawingPickExtension<MeasurementDraft | null>,
    'pascal:editor/floorplan': {
      referencedSelectionAnnotationRole: 'measurement',
    } satisfies FloorplanNodeExtension,
  },
  floorplanAffordances: {
    'move-measurement-vertex': measurementMoveVertexAffordance,
  },
  affordanceTools: {
    selection: () => import('./selection'),
  },
  toolHints: [
    { key: 'Left click', label: 'Place measurement point' },
    { key: 'Enter', label: 'Finish measurement' },
    { key: 'Backspace', label: 'Remove last point' },
    { key: 'Esc', label: 'Finish and continue' },
  ],
}
