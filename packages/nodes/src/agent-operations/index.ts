import type { AgentOperation, AgentOperations } from '@pascal-app/core/agent-operations'
import { checkKitchenClearance, finishKitchenRun } from '../cabinet/finish-operation'
import { editDuct } from '../duct-segment/edit-operation'
import { connectPipe } from '../pipe-segment/connect-operation'
import { editPipeGrade } from '../pipe-segment/grade-operation'
import { offsetPipe } from '../pipe-segment/offset-operation'
import { resizePipe } from '../pipe-segment/resize-operation'

export { checkKitchenClearance, finishKitchenRun }

// v1 measurements are decoded into the tool's advertised unit (inches).
// Scene operations and inspector previews share the same SI planner.
function inchProfile<I extends { diameter?: number; width?: number; height?: number }>(
  operation: AgentOperation<I>,
): AgentOperation<I> {
  return (nodes, input, context) => {
    const converted = { ...input }
    for (const key of ['diameter', 'width', 'height'] as const) {
      const size = input[key]
      if (size !== undefined) converted[key] = size * 0.0254
    }
    return operation(nodes, converted, context)
  }
}

export const builtinAgentOperations = {
  pipe_connect: inchProfile(connectPipe),
  pipe_offset: offsetPipe,
  pipe_resize: inchProfile(resizePipe),
  pipe_grade: editPipeGrade,
  duct_edit: inchProfile(editDuct),
  kitchen_finish_run: finishKitchenRun,
  kitchen_check_clearance: checkKitchenClearance,
} satisfies AgentOperations
