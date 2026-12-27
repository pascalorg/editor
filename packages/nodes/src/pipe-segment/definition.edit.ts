import { keyLabel } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { pipeHandles } from '../shared/run-handles'
import { createRunHangerToolHint } from '../shared/run-hanger-mode'
import { pipeRunToolOptions } from '../shared/run-tool-options'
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
  handles: (pipe, sceneApi) => [pipeMoveHandle(pipe), ...pipeHandles(pipe, sceneApi)],
  floorplanDependsOnSiblings: true,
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
