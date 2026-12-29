'use client'

import {
  formatFixed,
  isToolKey,
  type PipeSegmentNode,
  TUNING,
  usePascalI18n,
} from '@pascal-app/core'
import {
  EDITOR_LAYER,
  triggerSFX,
  useEditor,
  usePathDraftPreview,
  useRegistryToolContext,
} from '@pascal-app/editor'
import {
  DistributionRunCursor,
  RUN_PREVIEW_OPACITY,
  type RunPoint,
  stepNominalRunSize,
} from '@pascal-app/editor/distribution'
import { useEffect, useState } from 'react'
import { Vector3 } from 'three'
import { ConnectionFeedback } from '../shared/connection-feedback'
import { LevelOffsetGroup } from '../shared/level-offset-group'
import { isPortKind } from '../shared/linked-port'
import { PipeFittingGhost } from '../shared/mep-ghost'
import { DWV_PORT_SYSTEMS, runSectionHalfSizeM } from '../shared/port-systems'
import { RunHangerPreview } from '../shared/run-hanger-controls'
import { useRunHangerMode } from '../shared/run-hanger-mode'
import { alongCollar } from '../shared/run-leg'
import { clearRunContinuation } from '../shared/run-tool-options'
import { updateToolDefaults } from '../shared/tool-options'
import { useRunHangers, useRunLeg } from '../shared/use-run-leg'
import { currentPipeContinuationSeed } from './continuation'
import { pipeSegmentDefinition } from './definition'
import { planPipeLeg } from './draw-plan'
import { pipeGradeLabel } from './grade-label'
import { applyPipeGrade, pipeGrade } from './slope'

const PIPE_DIAMETERS_M = [1.25, 1.5, 2, 3, 4, 6].map((size) => size * 0.0254)

const PipeSegmentTool = () => {
  const i18n = usePascalI18n()
  const { activeLevelId, sceneApi, unit } = useRegistryToolContext()
  const [continuationSeed] = useState(currentPipeContinuationSeed)
  const settings = useEditor((state) => state.toolDefaults['pipe-segment'])
  const toolDefaults = settings as Partial<PipeSegmentNode> | undefined
  const { autoHangers, hangerStyle } = useRunHangers(
    'pipe-segment',
    settings,
    continuationSeed?.pipe,
  )
  const defaults = pipeSegmentDefinition.defaults() as {
    diameter: number
    pipeMaterial: PipeSegmentNode['pipeMaterial']
    system: PipeSegmentNode['system']
  }
  const system = toolDefaults?.system ?? continuationSeed?.pipe.system ?? defaults.system
  const setSystem = (
    value:
      | PipeSegmentNode['system']
      | ((current: PipeSegmentNode['system']) => PipeSegmentNode['system']),
  ) =>
    updateToolDefaults('pipe-segment', {
      system: typeof value === 'function' ? value(system) : value,
    })
  const sloped = settings?.fall === 'sloped'
  const setSloped = (value: (current: boolean) => boolean) =>
    updateToolDefaults('pipe-segment', { fall: value(sloped) ? 'sloped' : 'level' })
  const slopePercent = typeof settings?.gradePercent === 'number' ? settings.gradePercent : 100 / 48
  const slopeDirection = settings?.flowDirection === 'reverse' ? -1 : 1
  const grade = sloped && system === 'waste' ? (slopeDirection * slopePercent) / 100 : null
  const diameter = toolDefaults?.diameter ?? continuationSeed?.pipe.diameter ?? defaults.diameter
  const setDiameter = (diameter: number) => updateToolDefaults('pipe-segment', { diameter })
  const pipeMaterial =
    toolDefaults?.pipeMaterial ?? continuationSeed?.pipe.pipeMaterial ?? defaults.pipeMaterial
  const setPipeMaterial = (pipeMaterial: PipeSegmentNode['pipeMaterial']) =>
    updateToolDefaults('pipe-segment', { pipeMaterial })

  useEffect(() => {
    if (continuationSeed)
      updateToolDefaults('pipe-segment', {
        system: continuationSeed.pipe.system,
        diameter: continuationSeed.pipe.diameter,
        pipeMaterial: continuationSeed.pipe.pipeMaterial,
      })
  }, [continuationSeed])

  const run = useRunLeg(
    planPipeLeg,
    {
      ...settings,
      autoHangers,
      hangerStyle,
      diameter,
      pipeMaterial,
      system,
      grade,
    },
    continuationSeed,
    DWV_PORT_SYSTEMS,
    TUNING.run.pipeSide,
    {
      toolName: 'pipe-segment',
      surfaceClearance: (surface) => (surface ? runSectionHalfSizeM(diameter) : 0),
      minimumSegmentLength: 0.05,
      resolveFreeEnd: (start, end, startConnection) => {
        const port = startConnection.port
        if (
          port &&
          !isPortKind(sceneApi.get(port.nodeId), 'pipe-segment') &&
          port.nodeId !== continuationSeed?.promotedFitting?.id
        ) {
          return alongCollar(start, end, port)
        }
        return grade === null ? end : applyPipeGrade(start, end, grade)
      },
      inheritFromConnection: ({ port, body }) => {
        const ownerId = port?.nodeId ?? body?.nodeId
        const owner = ownerId ? sceneApi.get(ownerId) : null
        if (!isPortKind(owner, 'pipe-segment')) {
          if (port && (port.system === 'waste' || port.system === 'vent')) {
            setDiameter(port.diameter)
            setSystem(port.system)
            if (owner && 'pipeMaterial' in owner) setPipeMaterial(owner.pipeMaterial)
            const grade = pipeGrade([0, 0, 0], [...port.direction]) ?? 0
            updateToolDefaults('pipe-segment', {
              fall: Math.abs(grade) > 1e-6 ? 'sloped' : 'level',
              gradePercent: Math.abs(grade) * 100,
              flowDirection: grade < 0 ? 'reverse' : 'forward',
            })
          }
          return
        }
        setDiameter(owner.diameter)
        setPipeMaterial(owner.pipeMaterial)
        setSystem(owner.system)
        const index = body?.segmentIndex ?? (port?.id === 'start' ? 0 : owner.path.length - 2)
        const grade = pipeGrade(owner.path[index]!, owner.path[index + 1]!)
        if (grade !== null) {
          const inherited = port?.id === 'start' ? -grade : grade
          updateToolDefaults('pipe-segment', {
            fall: Math.abs(grade) > 1e-6 ? 'sloped' : 'level',
            gradePercent: Math.abs(grade) * 100,
            flowDirection: inherited < 0 ? 'reverse' : 'forward',
          })
        }
      },
      onShortcut: (event) => {
        if (isToolKey(event.key, 'smaller') || isToolKey(event.key, 'larger')) {
          event.preventDefault()
          const next = stepNominalRunSize(
            PIPE_DIAMETERS_M,
            diameter,
            isToolKey(event.key, 'larger') ? 1 : -1,
          )
          if (next !== diameter) setDiameter(next)
          triggerSFX('sfx:grid-snap')
        } else if (isToolKey(event.key, 'system')) {
          event.preventDefault()
          setSystem((value) => (value === 'waste' ? 'vent' : 'waste'))
          triggerSFX('sfx:grid-snap')
        } else if (isToolKey(event.key, 'slope')) {
          event.preventDefault()
          setSloped((value) => !value)
          triggerSFX('sfx:grid-snap')
        } else if (isToolKey(event.key, 'hangers')) {
          event.preventDefault()
          useRunHangerMode.getState().toggle('pipe-segment')
          triggerSFX('sfx:grid-snap')
        }
      },
    },
  )

  const refreshCursor = run.refreshCursor
  // biome-ignore lint/correctness/useExhaustiveDependencies: settings must refresh a stationary cursor
  useEffect(() => {
    if (!run.verticalActive) refreshCursor()
  }, [sloped, slopePercent, slopeDirection, system, diameter, run.verticalActive, refreshCursor])

  const displayStart = run.start
  const { previewPlan } = run

  useEffect(() => {
    usePathDraftPreview
      .getState()
      .setDraft('pipe-segment', displayStart ? [displayStart] : [], run.cursor, {
        autoHangers,
        hangerStyle,
        diameter,
        system,
      })
  }, [autoHangers, hangerStyle, diameter, displayStart, run.cursor, system])
  useEffect(() => () => usePathDraftPreview.getState().clear('pipe-segment'), [])
  useEffect(() => () => clearRunContinuation('pipe-segment'), [])

  if (!activeLevelId) return null
  return (
    <LevelOffsetGroup>
      <ConnectionFeedback
        detail={
          displayStart && run.cursor
            ? i18n._({
                id: 'node.pipeSegment.tool.gradeDetail',
                message: '{grade} · {start} → {end} m',
                values: {
                  grade: pipeGradeLabel(displayStart, run.cursor, i18n),
                  start: formatFixed(displayStart[1], 2, i18n.getLocale()),
                  end: formatFixed(run.cursor[1], 2, i18n.getLocale()),
                },
              })
            : undefined
        }
        point={run.cursor}
        target={run.endConnection.port}
        screen={run.snapScreen ?? run.cursorScreen}
        error={
          run.cursorScreen ? (previewPlan?.validationMessage ?? run.validationMessage) : undefined
        }
        profile={{ diameter, system }}
      />
      <DistributionRunCursor
        verticalActive={run.verticalActive}
        cursor={run.cursor}
        directionMode={run.directionMode}
        routingMode={run.routingMode}
        extraParts={[{ key: 'diameter', prefix: 'Ø', value: diameter }]}
        lengthInput={run.lengthInput}
        onLengthInputChange={run.onLengthInputChange}
        onDirectionSelect={run.onDirectionSelect}
        validationMessage={previewPlan?.validationMessage ?? run.validationMessage}
        snapTarget={run.snapTarget}
        snapScreen={run.snapScreen}
        start={displayStart}
        startDirection={run.startConnection.port?.direction ?? null}
        unit={unit}
      />
      {run.snapTarget && (
        <mesh layers={EDITOR_LAYER} position={run.snapTarget}>
          <sphereGeometry args={[0.1, 24, 16]} />
          <meshBasicMaterial color="#818cf8" depthTest={false} opacity={0.35} transparent />
        </mesh>
      )}
      {displayStart && (
        <mesh layers={EDITOR_LAYER} position={displayStart}>
          <sphereGeometry args={[0.05, 16, 12]} />
          <meshBasicMaterial color="#818cf8" depthTest={false} />
        </mesh>
      )}
      {previewPlan?.runs.map((pipe, index) => (
        <PreviewPipe key={index} a={pipe.path[0]!} b={pipe.path.at(-1)!} diameterM={diameter} />
      ))}
      {previewPlan?.runs.map((pipe, index) => (
        <RunHangerPreview key={`hanger-${index}`} run={pipe} levelId={activeLevelId} />
      ))}
      {previewPlan?.fittings.map((fitting, index) => (
        <PipeFittingGhost key={index} fitting={fitting} />
      ))}
    </LevelOffsetGroup>
  )
}

function PreviewPipe({ a, b, diameterM }: { a: RunPoint; b: RunPoint; diameterM: number }) {
  const start = new Vector3(...a)
  const end = new Vector3(...b)
  const direction = new Vector3().subVectors(end, start)
  const length = direction.length()
  if (length < 1e-4) return null
  direction.normalize()
  const midpoint = new Vector3().addVectors(start, end).multiplyScalar(0.5)
  const radius = diameterM / 2
  return (
    <mesh
      layers={EDITOR_LAYER}
      position={midpoint.toArray()}
      ref={(mesh) => {
        if (mesh) mesh.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), direction)
      }}
    >
      <cylinderGeometry args={[radius, radius, length, 20, 1, false]} />
      <meshBasicMaterial
        color="#818cf8"
        depthTest={false}
        opacity={RUN_PREVIEW_OPACITY}
        transparent
      />
    </mesh>
  )
}

export default PipeSegmentTool
