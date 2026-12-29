'use client'

import {
  type RampNode,
  rampStations,
  useLiveNodeOverrides,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { type HeldPress, holdPress } from '@pascal-app/editor'
import { type PointerEvent, useEffect, useRef, useState } from 'react'
import { CommittedSlider } from '../shared/committed-slider'
import { moveRampPoint, type PlanPoint, rampSegmentFrames, rampSegmentThrough } from './centreline'

/** What a stretch of the centreline is, as the panel and the drawing tool name it. */
export const SEGMENT_TYPES = {
  line: /* i18n */ { id: 'node.ramp.segment.line', message: 'Line' },
  arc: /* i18n */ { id: 'node.ramp.segment.arc', message: 'Arc' },
}

type Grip = { kind: 'point' | 'bend'; index: number }

/** The same little plan editor is available from either viewport's inspector. */
export function RampCentrelineEditor({
  node,
  commit,
  report,
}: {
  node: RampNode
  commit: (patch: Partial<RampNode>) => void
  report: (message: string | null) => void
}) {
  const i18n = usePascalI18n()
  const [preview, setPreview] = useState<RampNode>(node)
  const [activeSegment, setActiveSegment] = useState(0)
  const held = useRef<HeldPress | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const frames = rampSegmentFrames(preview)
  const stations = rampStations(preview)
  const original = rampStations(node)
  const xs = original.map((station) => station.point[0])
  const zs = original.map((station) => station.point[1])
  const minX = Math.min(...xs) - node.width
  const minZ = Math.min(...zs) - node.width
  const size = Math.max(Math.max(...xs) - minX + node.width, Math.max(...zs) - minZ + node.width, 5)
  const radius = size / 55
  useEffect(() => {
    setPreview(node)
    setActiveSegment((index) => Math.min(index, node.segments.length - 1))
  }, [node])
  useEffect(() => () => held.current?.cancel(), [])

  const reshaped = (grip: Grip, point: PlanPoint): Partial<RampNode> | null => {
    if (grip.kind === 'point') return moveRampPoint(node, grip.index, point)
    const bent = rampSegmentFrames(node)[grip.index]
    if (!bent) return null
    const segments = [...node.segments]
    segments[grip.index] = rampSegmentThrough(bent.start, bent.end, point)
    return { segments }
  }
  const start = (event: PointerEvent<SVGCircleElement>, grip: Grip) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    if (grip.kind === 'bend') setActiveSegment(grip.index)
    let patch: Partial<RampNode> | null = null
    const over = () => {
      useLiveNodeOverrides.getState().clear(node.id)
      useScene.getState().markDirty(node.id)
      setPreview(node)
    }
    held.current = holdPress({
      press: event,
      kind: 'handle-drag',
      scope: { kind: 'handle-drag', nodeId: node.id, handle: 'ramp-centreline' },
      onMove: ({ clientX, clientY }) => {
        const matrix = svgRef.current?.getScreenCTM()
        if (!matrix) return
        const { x, y } = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse())
        try {
          patch = reshaped(grip, [x, y])
          if (!patch) return
          const next = { ...node, ...patch }
          rampStations(next)
          setPreview(next)
          useLiveNodeOverrides.getState().set(node.id, patch)
          useScene.getState().markDirty(node.id)
          report(null)
        } catch (error) {
          patch = null
          report(error instanceof Error ? error.message : String(error))
        }
      },
      onRelease: () => {
        over()
        if (patch) commit(patch)
      },
      onCancel: over,
    })
  }
  const frame = frames[activeSegment]
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        {i18n._({
          id: 'node.ramp.centreline.help',
          message:
            'Drag orange endpoints to route the ramp. Drag a blue midpoint sideways to bend a segment into an arc.',
        })}
      </p>
      <svg
        aria-label={i18n._({
          id: 'node.ramp.centreline.editor',
          message: 'Ramp centreline editor',
        })}
        className="w-full rounded border border-border bg-background"
        ref={svgRef}
        style={{ touchAction: 'none' }}
        viewBox={`${minX} ${minZ} ${size} ${size}`}
      >
        <polyline
          fill="none"
          points={stations.map((station) => station.point.join(',')).join(' ')}
          stroke="#a8a29e"
          strokeLinecap="butt"
          strokeLinejoin="round"
          strokeWidth={node.width}
        />
        <polyline
          fill="none"
          points={stations.map((station) => station.point.join(',')).join(' ')}
          stroke="#0369a1"
          strokeWidth={radius / 3}
        />
        {[preview.start, ...frames.map((part) => part.end)].map((point, index) => (
          <circle
            aria-label={i18n._({
              id: 'node.ramp.centreline.endpoint',
              message: 'Endpoint {index}',
              values: { index: index + 1 },
            })}
            cx={point[0]}
            cy={point[1]}
            fill="#fb923c"
            key={`point-${index}`}
            onPointerDown={(event) => start(event, { kind: 'point', index })}
            r={radius}
            style={{ cursor: 'grab' }}
          />
        ))}
        {frames.map((part, index) => (
          <circle
            aria-label={i18n._({
              id: 'node.ramp.centreline.bend',
              message: 'Bend segment {index}',
              values: { index: index + 1 },
            })}
            cx={part.midpoint[0]}
            cy={part.midpoint[1]}
            fill={index === activeSegment ? '#0284c7' : '#7dd3fc'}
            key={`bend-${index}`}
            onPointerDown={(event) => start(event, { kind: 'bend', index })}
            r={radius}
            style={{ cursor: 'grab' }}
          />
        ))}
      </svg>
      <label className="flex items-center justify-between text-xs">
        {i18n._({ id: 'node.ramp.centreline.segment', message: 'Segment' })}
        <select
          aria-label={i18n._({ id: 'node.ramp.centreline.rampSegment', message: 'Ramp segment' })}
          className="rounded border border-border bg-background px-2 py-1"
          onChange={(event) => setActiveSegment(Number(event.target.value))}
          value={activeSegment}
        >
          {frames.map((part, index) => (
            <option key={index} value={index}>
              {index + 1} · {i18n._(SEGMENT_TYPES[part.segment.type])}
            </option>
          ))}
        </select>
      </label>
      {frame && (
        <>
          <CommittedSlider
            label={i18n._({ id: 'node.ramp.centreline.endX', message: 'End X' })}
            onCommit={(x) => commit(moveRampPoint(node, activeSegment + 1, [x, frame.end[1]]))}
            value={frame.end[0]}
          />
          <CommittedSlider
            label={i18n._({ id: 'node.ramp.centreline.endZ', message: 'End Z' })}
            onCommit={(z) => commit(moveRampPoint(node, activeSegment + 1, [frame.end[0], z]))}
            value={frame.end[1]}
          />
          {frame.segment.type === 'arc' && (
            <>
              <CommittedSlider
                label={i18n._({ id: 'node.ramp.centreline.sweep', message: 'Arc sweep' })}
                onCommit={(degrees) => {
                  const segments = [...node.segments]
                  segments[activeSegment] = {
                    ...(frame.segment as Extract<RampNode['segments'][number], { type: 'arc' }>),
                    sweep: (degrees * Math.PI) / 180,
                  }
                  commit({ segments })
                }}
                unit="°"
                value={(frame.segment.sweep * 180) / Math.PI}
              />
              <button
                className="rounded-full border border-border px-3 py-1 text-xs"
                onClick={() => {
                  const segments = [...node.segments]
                  segments[activeSegment] = { type: 'line', end: frame.end }
                  commit({ segments })
                }}
                type="button"
              >
                {i18n._({ id: 'node.ramp.centreline.straighten', message: 'Straighten segment' })}
              </button>
            </>
          )}
          <button
            className="ml-2 rounded-full border border-border px-3 py-1 text-xs"
            onClick={() => {
              const segments = [...node.segments]
              const pieces =
                frame.segment.type === 'line'
                  ? [
                      { type: 'line' as const, end: frame.midpoint },
                      { type: 'line' as const, end: frame.end },
                    ]
                  : [
                      { ...frame.segment, sweep: frame.segment.sweep / 2 },
                      { ...frame.segment, sweep: frame.segment.sweep / 2 },
                    ]
              segments.splice(activeSegment, 1, ...pieces)
              commit({ segments })
            }}
            type="button"
          >
            {i18n._({ id: 'node.ramp.centreline.split', message: 'Split segment' })}
          </button>
        </>
      )}
    </div>
  )
}
