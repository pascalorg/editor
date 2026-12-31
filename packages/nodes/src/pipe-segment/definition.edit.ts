import { keyLabel } from '@pascal-app/core'
import { DRAWING_LEG_EXTENSION_KEY, type DrawingLegExtension } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { pipeHandles } from '../shared/run-handles'
import { createRunHangerToolHint } from '../shared/run-hanger-mode'
import { pipeRunToolOptions } from '../shared/run-tool-options'
import { drawPipe } from './draw-plan'
import { pipeMoveHandle } from './move'
import { pipeSegmentParametrics } from './parametrics'
import { PipePicture } from './preview'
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
  extensions: {
    [DRAWING_LEG_EXTENSION_KEY]: {
      recipe: drawPipe,
      Preview: PipePicture,
    } satisfies DrawingLegExtension,
  },
  toolChoices: [
    { key: keyLabel('system'), patches: [{ system: 'vent' }, { system: 'waste' }] },
    { key: keyLabel('hangers'), patches: [{ autoHangers: true }, { autoHangers: false }] },
    {
      key: keyLabel('slope'),
      patches: [{ fall: 'sloped' }, { fall: 'level' }] as Partial<
        PipeSegmentNode & { fall: string }
      >[],
    },
  ],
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
