'use client'
import { type AnyNodeId, type PipeSegmentNode, usePascalI18n, useScene } from '@pascal-app/core'
import { SliderControl } from '@pascal-app/editor'
import { useMemo, useState } from 'react'
import { isPortKind } from '../shared/linked-port'
import { offsetPipe, type PipeOffsetInput } from './offset-operation'

type Point = [number, number, number]
export default function PipeOffsetInspector({ node }: { node: PipeSegmentNode }) {
  const i18n = usePascalI18n()
  const [open, setOpen] = useState(false)
  return (
    <section className="space-y-2 border-t px-3 py-3 text-xs">
      <button
        type="button"
        aria-expanded={open}
        className="w-full text-left text-sm font-medium"
        onClick={() => setOpen(!open)}
      >
        {i18n._({
          id: 'node.pipeSegment.offsetInspector.offsetAroundObstacle',
          message: 'Offset around obstacle',
        })}
      </button>
      {open && <OffsetForm node={node} />}
    </section>
  )
}
function OffsetForm({ node }: { node: PipeSegmentNode }) {
  const i18n = usePascalI18n()
  const nodes = useScene((state) => state.nodes)
  const start = node.path[0]!,
    end = node.path.at(-1)!
  const length = Math.hypot(end[0] - start[0], end[2] - start[2])
  const [input, setInput] = useState<PipeOffsetInput>({
    nodeId: node.id,
    from: Number((length / 4).toFixed(3)),
    to: Number(((length * 3) / 4).toFixed(3)),
    offset: Number(Math.min(0.5, length / 8).toFixed(3)),
  })
  const [notice, setNotice] = useState('')
  const [appliedPath, setAppliedPath] = useState<string | null>(null)
  const fieldLabels = {
    from: i18n._({ id: 'node.pipeSegment.offsetInspector.firstBend', message: 'First bend (m)' }),
    to: i18n._({ id: 'node.pipeSegment.offsetInspector.lastBend', message: 'Last bend (m)' }),
    offset: i18n._({
      id: 'node.pipeSegment.offsetInspector.verticalOffset',
      message: 'Vertical offset (m)',
    }),
  }
  const preview = useMemo(() => {
    try {
      return { outcome: offsetPipe(nodes, input, { activeLevelId: node.parentId }), error: '' }
    } catch (error) {
      return {
        outcome: null,
        error:
          error instanceof Error
            ? error.message
            : i18n._({
                id: 'node.pipeSegment.offsetInspector.unableToPlanOffset',
                message: 'Unable to plan offset.',
              }),
      }
    }
  }, [nodes, input, node.parentId, i18n])
  const paths = (preview.outcome?.result.paths ?? []) as Point[][]
  const all = [start, end, ...paths.flat()]
  const minY = Math.min(...all.map((p) => p[1])),
    maxY = Math.max(...all.map((p) => p[1]))
  const project = (p: Point) => {
    const distance =
      ((p[0] - start[0]) * (end[0] - start[0]) + (p[2] - start[2]) * (end[2] - start[2])) /
      (length || 1)
    return `${16 + (228 * distance) / (length || 1)},${100 - (80 * (p[1] - minY)) / (maxY - minY || 1)}`
  }
  const apply = () => {
    try {
      const outcome = offsetPipe(useScene.getState().nodes, input, { activeLevelId: node.parentId })
      useScene.getState().applyNodeChanges({
        create: outcome.changes?.create?.map((entry) => ({
          ...entry,
          parentId: entry.parentId as AnyNodeId,
        })),
        update: outcome.changes?.update?.map((entry) => ({ ...entry, id: entry.id as AnyNodeId })),
      })
      setNotice(
        i18n._({
          id: 'node.pipeSegment.offsetInspector.offsetAppliedInOneUndoStep',
          message: 'Offset applied in one undo step. End connections stayed fixed.',
        }),
      )
      const appliedNode = useScene.getState().nodes[node.id]
      setAppliedPath(
        isPortKind(appliedNode, 'pipe-segment') ? JSON.stringify(appliedNode.path) : null,
      )
    } catch (error) {
      setNotice(
        error instanceof Error
          ? error.message
          : i18n._({
              id: 'node.pipeSegment.offsetInspector.unableToApplyOffset',
              message: 'Unable to apply offset.',
            }),
      )
    }
  }
  if (appliedPath === JSON.stringify(node.path)) return <p role="status">{notice}</p>
  return (
    <div className="space-y-2">
      <p>
        {i18n._({
          id: 'node.pipeSegment.offsetInspector.chooseTheFirstAndLastBend',
          message:
            'Choose the first and last bend by horizontal distance from the start. Positive offset goes up; negative goes down. Each connector uses the offset height in horizontal travel.',
        })}
      </p>
      {(['from', 'to', 'offset'] as const).map((key) => (
        <SliderControl
          ariaLabel={fieldLabels[key]}
          key={key}
          label={fieldLabels[key]}
          onChange={(next) => {
            setInput({ ...input, [key]: next })
            setNotice('')
          }}
          precision={2}
          restoreOnCommit={false}
          step={0.05}
          unit="m"
          value={Number.isFinite(input[key]) ? input[key] : 0}
        />
      ))}
      {paths.length > 0 && (
        <>
          <svg
            viewBox="0 0 260 120"
            role="img"
            aria-label={i18n._({
              id: 'node.pipeSegment.offsetInspector.pipeOffsetSideProfilePreview',
              message: 'Pipe offset side profile preview',
            })}
            className="w-full rounded border"
          >
            <polyline
              points={[start, end].map(project).join(' ')}
              fill="none"
              stroke="currentColor"
              strokeDasharray="4 4"
              opacity={0.4}
            />
            <polyline
              points={paths.flat().map(project).join(' ')}
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
            />
            {[start, end].map((point, index) => {
              const [cx, cy] = project(point).split(',')
              return <circle key={index} cx={cx} cy={cy} r={3} fill="currentColor" />
            })}
          </svg>
          <p>
            {i18n._({
              id: 'node.pipeSegment.offsetInspector.sideProfileSchematicFourBendsFive',
              message:
                'Side profile (schematic). Four bends · five pipe sections. Parallel sections keep the original grade; both end connections stay fixed.',
            })}
          </p>
          {preview.outcome?.result.uphill === true && (
            <p role="note">
              {i18n._({
                id: 'node.pipeSegment.offsetInspector.thisOffsetIncludesAnUphillWaste',
                message:
                  'This offset includes an uphill waste section. It does not provide continuous downhill drainage.',
              })}
            </p>
          )}
        </>
      )}
      <p className="text-muted-foreground">
        {i18n._({
          id: 'node.pipeSegment.offsetInspector.checkObstacleClearanceThePreviewDoes',
          message: 'Check obstacle clearance. The preview does not detect collisions.',
        })}
      </p>
      {preview.error && <p role="alert">{preview.error}</p>}
      <button
        type="button"
        disabled={!preview.outcome}
        className="w-full rounded border p-1 disabled:opacity-50"
        onClick={apply}
      >
        {i18n._({
          id: 'node.pipeSegment.offsetInspector.applyPipeOffset',
          message: 'Apply pipe offset',
        })}
      </button>
      {notice && <p role="status">{notice}</p>}
    </div>
  )
}
