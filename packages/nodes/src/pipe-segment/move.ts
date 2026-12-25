import { defaultI18n, type PointHandle } from '@pascal-app/core'
import { runMoveHandle } from '../shared/run-move'
import { pipeUpdatesPreserveGrades } from './grade-operation'
import type { PipeSegmentNode } from './schema'

/** A pipe goes nowhere that would change the grade of one it is joined to. */
export const pipeMoveHandle = (pipe: PipeSegmentNode): PointHandle<PipeSegmentNode> =>
  runMoveHandle(pipe, {
    radius: ({ diameter }) => diameter / 2,
    refuse: (updates, nodes) =>
      pipeUpdatesPreserveGrades(nodes, updates)
        ? null
        : defaultI18n._(
            /* i18n */ {
              id: 'node.pipeSegment.moveTool.connectedGradeBlocked',
              message:
                'This move would change a connected pipe’s grade. Choose another position or press Esc to cancel.',
            },
          ),
  })
