'use client'
import { type AnyNodeId, type PipeSegmentNode, usePascalI18n, useScene } from '@pascal-app/core'
import { formatLinearMeasurement, SliderControl } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useState } from 'react'
import RunHangerInspector from '../shared/run-hanger-inspector'
import { pipeGradeLabel } from './grade-label'
import { editPipeGrade, type PipeGradeInput } from './grade-operation'
import PipeOffsetInspector from './offset-inspector'
import PipeResizeInspector from './resize-inspector'
import { pipeGrade } from './slope'

export default function PipeGradeInspector({ node }: { node: PipeSegmentNode }) {
  return (
    <>
      <PipeResizeInspector key={`size:${node.id}:${node.diameter}`} node={node} />
      <GradeForm key={`${node.id}:${JSON.stringify(node.path)}`} node={node} />
      <PipeOffsetInspector key={`offset:${node.id}`} node={node} />
      <RunHangerInspector node={node} />
    </>
  )
}
function GradeForm({ node }: { node: PipeSegmentNode }) {
  const i18n = usePascalI18n()
  const unit = useViewer((state) => state.unit)
  const notation = useViewer((state) => state.metricNotation)
  const initial = pipeGrade(node.path[0]!, node.path[1]!) ?? 0
  const [grade, setGrade] = useState(Math.abs(initial) * 100)
  const [flow, setFlow] = useState<'forward' | 'reverse'>(initial < 0 ? 'reverse' : 'forward')
  const [anchor, setAnchor] = useState<'start' | 'end'>('start')
  const [elevation, setElevation] = useState(node.path[0]![1])
  const [message, setMessage] = useState('')
  const apply = (input: Partial<PipeGradeInput>) => {
    try {
      const outcome = editPipeGrade(
        useScene.getState().nodes,
        { nodeId: node.id, action: 'grade', anchor, ...input },
        { activeLevelId: node.parentId },
      )
      useScene.getState().applyNodeChanges({
        update: outcome.changes?.update?.map((entry) => ({
          ...entry,
          id: entry.id as AnyNodeId,
        })),
      })
      setMessage('Applied in one undo step.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to edit pipe.')
    }
  }
  return (
    <section className="space-y-2 border-t px-3 py-3 text-xs">
      <h3 className="text-sm font-medium">
        {i18n._({ id: 'node.pipeSegment.gradeInspector.gradeAndFlow', message: 'Grade and flow' })}
      </h3>
      <p>
        {i18n._({
          id: 'node.pipeSegment.gradeInspector.centerlineHeights',
          message: 'Centerline elevations above level: start {start} · end {end}',
          values: {
            start: formatLinearMeasurement(node.path[0]![1], unit, notation),
            end: formatLinearMeasurement(node.path.at(-1)![1], unit, notation),
          },
        })}
      </p>
      {node.path.slice(1).map((point, index) => (
        <p key={`${index}:${point.join(',')}`}>
          {i18n._({
            id: 'node.pipeSegment.gradeInspector.leg',
            message: 'Leg {number}: {grade}',
            values: {
              number: String(index + 1),
              grade: pipeGradeLabel(node.path[index]!, point, i18n),
            },
          })}
        </p>
      ))}
      <p className="text-muted-foreground">
        {i18n._({
          id: 'node.pipeSegment.gradeInspector.arrowsShowDownhillDirectionLevelRuns',
          message:
            'Arrows show downhill direction. Level runs have no gravity fall. Editing a path point preserves each leg’s grade.',
        })}
      </p>
      <SliderControl
        ariaLabel={i18n._({
          id: 'node.pipeSegment.gradeInspector.pipeGradePercent',
          message: 'Pipe grade percent',
        })}
        label={i18n._({ id: 'node.pipeSegment.gradeInspector.grade', message: 'Grade (%)' })}
        min={0}
        onChange={setGrade}
        precision={1}
        restoreOnCommit={false}
        step={0.1}
        unit="%"
        value={Number.isFinite(grade) ? grade : 0}
      />
      <select
        aria-label={i18n._({
          id: 'node.pipeSegment.gradeInspector.pipeDownhillFlow',
          message: 'Pipe downhill flow',
        })}
        className="w-full border bg-background p-1"
        value={flow}
        onChange={(event) => setFlow(event.target.value as typeof flow)}
      >
        <option value="forward">
          {i18n._({ id: 'node.pipeSegment.gradeInspector.startEnd', message: 'Start → end' })}
        </option>
        <option value="reverse">
          {i18n._({ id: 'node.pipeSegment.gradeInspector.endStart', message: 'End → start' })}
        </option>
      </select>
      <select
        aria-label={i18n._({
          id: 'node.pipeSegment.gradeInspector.fixedPipeEndpoint',
          message: 'Fixed pipe endpoint',
        })}
        className="w-full border bg-background p-1"
        value={anchor}
        onChange={(event) => {
          const next = event.target.value as typeof anchor
          setAnchor(next)
          setElevation(next === 'start' ? node.path[0]![1] : node.path.at(-1)![1])
        }}
      >
        <option value="start">
          {i18n._({
            id: 'node.pipeSegment.gradeInspector.keepStartElevation',
            message: 'Keep start elevation',
          })}
        </option>
        <option value="end">
          {i18n._({
            id: 'node.pipeSegment.gradeInspector.keepEndElevation',
            message: 'Keep end elevation',
          })}
        </option>
      </select>
      <button
        type="button"
        className="w-full rounded border p-1"
        onClick={() => apply({ gradePercent: grade, flow })}
      >
        {i18n._({
          id: 'node.pipeSegment.gradeInspector.applyGradeToHorizontalLegs',
          message: 'Apply grade to horizontal legs',
        })}
      </button>
      <SliderControl
        ariaLabel={i18n._({
          id: 'node.pipeSegment.gradeInspector.pipeAnchorElevation',
          message: 'Pipe anchor elevation',
        })}
        label={
          anchor === 'start'
            ? i18n._({
                id: 'node.pipeSegment.gradeInspector.startElevationLabel',
                message: 'Start elevation',
              })
            : i18n._({
                id: 'node.pipeSegment.gradeInspector.endElevationLabel',
                message: 'End elevation',
              })
        }
        onChange={setElevation}
        precision={2}
        restoreOnCommit={false}
        step={0.01}
        unit="m"
        value={Number.isFinite(elevation) ? elevation : 0}
      />
      <button
        type="button"
        className="w-full rounded border p-1"
        onClick={() => apply({ action: 'elevation', elevation })}
      >
        {i18n._({
          id: 'node.pipeSegment.gradeInspector.moveElevationKeepGrades',
          message: 'Move elevation, keep grades',
        })}
      </button>
      {message && <p role="status">{message}</p>}
    </section>
  )
}
