import { keyLabel } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { createRunHangerToolHint } from '../shared/run-hanger-mode'
import { pipeRunToolOptions } from '../shared/run-tool-options'
import { pipeBranchAffordance, pipeContinuationAffordance } from './continuation'
import { pipeGradePointAffordance } from './grade-affordance'
import { pipeMoveHandle } from './move'
import { pipeSegmentParametrics } from './parametrics'
import type { PipeSegmentNode } from './schema'

export const pipeSegmentEditContribution: NodeEditContribution<typeof PipeSegmentNode> = {
  drafting: { surfaceQuery: true, cancelOnHistoryJump: true },
  // Directional run: like a wall, drafting sets a direction, so it takes the
  // structural snapping context (grid / lines / angles / off) with a 15° angle
  // lock available as a cyclable mode.
  snapProfile: 'structural',
  parametrics: pipeSegmentParametrics,
  handles: (pipe) => [pipeMoveHandle(pipe)],
  floorplanDependsOnSiblings: true,
  // 2D selection-time path-point handles — the floor-plan twin of the 3D
  // `affordanceTools.selection` handles. The builder emits an
  // `endpoint-handle` per path vertex; this drags the matching point.
  floorplanAffordances: {
    'move-path-point': pipeGradePointAffordance,
    'continue-run': pipeContinuationAffordance,
    'branch-run': pipeBranchAffordance,
  },
  // Selection-time path-point handles (drag to edit a committed run).
  // Editor-only UI (reads gridSnapStep, renders DimensionPill), so it
  // mounts via the editor's SelectionAffordanceManager — not `def.system`,
  // which the viewer package mounts for the read-only route.
  affordanceTools: {
    selection: () => import('./selection'),
  },
  tool: () => import('./tool'),
  toolOptions: pipeRunToolOptions,
  toolHints: [
    { key: 'Click', label: 'Start run' },
    { key: 'Click again', label: 'Place and continue' },
    { key: keyLabel('system'), label: 'Waste / vent' },
    { key: keyLabel('slope'), label: 'Slope / level' },
    createRunHangerToolHint('pipe-segment'),
    { key: keyLabel('smaller', 'larger'), label: 'Pipe size down / up' },
    { key: keyLabel('vertical'), label: 'Place one vertical leg' },
    { key: 'Alt', label: 'Draw freely' },
    { key: 'Esc', label: 'End run, then leave drawing' },
  ],
}
