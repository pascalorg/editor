'use client'

import { isToolKey, TUNING } from '@pascal-app/core'
import {
  EDITOR_LAYER,
  triggerSFX,
  useEditor,
  usePathDraftPreview,
  useRegistryToolContext,
} from '@pascal-app/editor'
import { DistributionRunCursor, stepNominalRunSize } from '@pascal-app/editor/distribution'
import { useEffect, useMemo, useRef, useState } from 'react'
import { type Group, Vector3 } from 'three'
import { getDuctFittingPorts } from '../duct-fitting/ports'
import type { DuctProfile as DraftProfile } from '../shared/auto-fitting'
import { ConnectionFeedback } from '../shared/connection-feedback'
import { LevelOffsetGroup } from '../shared/level-offset-group'
import { DuctSegmentGhost, FittingGhost } from '../shared/mep-ghost'
import { DUCT_PORT_SYSTEMS } from '../shared/port-systems'
import { RunHangerPreview } from '../shared/run-hanger-controls'
import { useRunHangerMode } from '../shared/run-hanger-mode'
import { alongCollar } from '../shared/run-leg'
import { clearRunContinuation } from '../shared/run-tool-options'
import { updateToolDefaults } from '../shared/tool-options'
import { useRunHangers, useRunLeg } from '../shared/use-run-leg'
import { currentDuctContinuationSeed } from './continuation'
import { ductSegmentDefinition } from './definition'
import { ductSurfaceClearanceM, fixedDuctCollar, inheritProfile, planDuctLeg } from './draw-plan'

/**
 * Nominal US round-duct sizes (metres): 4"–10" in 1" steps, 12"+ in 2"
 * steps — matches what flex and rigid round actually ship in.
 */
const DUCT_DIAMETERS_M = [4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20].map((size) => size * 0.0254)

const DuctSegmentTool = () => {
  const { activeLevelId, sceneApi, unit } = useRegistryToolContext()
  const cursorRef = useRef<Group>(null)
  const [continuationSeed] = useState(currentDuctContinuationSeed)
  const settings = useEditor((state) => state.toolDefaults['duct-segment'])
  const toolDefaults = settings as Partial<DraftProfile> | undefined
  const { autoHangers, hangerStyle } = useRunHangers(
    'duct-segment',
    settings,
    continuationSeed?.duct,
  )
  const initialProfile = useRef<DraftProfile | null>(null)
  if (!initialProfile.current)
    initialProfile.current = (() => {
      const defaults = ductSegmentDefinition.defaults() as DraftProfile
      const seeded = useEditor.getState().toolDefaults['duct-segment'] as
        | Partial<DraftProfile>
        | undefined
      return {
        shape: continuationSeed?.duct.shape ?? seeded?.shape ?? defaults.shape,
        diameter: continuationSeed?.duct.diameter ?? seeded?.diameter ?? defaults.diameter,
        width: continuationSeed?.duct.width ?? seeded?.width ?? defaults.width,
        height: continuationSeed?.duct.height ?? seeded?.height ?? defaults.height,
      }
    })()
  const profile = useMemo<DraftProfile>(
    () => ({
      shape: toolDefaults?.shape ?? initialProfile.current!.shape,
      diameter: toolDefaults?.diameter ?? initialProfile.current!.diameter,
      width: toolDefaults?.width ?? initialProfile.current!.width,
      height: toolDefaults?.height ?? initialProfile.current!.height,
    }),
    [toolDefaults?.shape, toolDefaults?.diameter, toolDefaults?.width, toolDefaults?.height],
  )
  const setProfile = (value: DraftProfile | ((current: DraftProfile) => DraftProfile)) =>
    updateToolDefaults('duct-segment', typeof value === 'function' ? value(profile) : value)
  const run = useRunLeg(
    planDuctLeg,
    {
      ...settings,
      ...profile,
      autoHangers,
      hangerStyle,
    },
    continuationSeed,
    DUCT_PORT_SYSTEMS,
    TUNING.run.ductSide,
    {
      toolName: 'duct-segment',
      surfaceClearance: (surface) =>
        surface ? ductSurfaceClearanceM(profile, surface.kind === 'wall') : 0,
      minimumSegmentLength: 0.08,
      resolveFreeEnd: (start, end, connection) => {
        const port = connection.port
        return port && fixedDuctCollar(sceneApi.get(port.nodeId))
          ? alongCollar(start, end, port)
          : end
      },
      inheritFromConnection: ({ port }) => {
        if (!port) return
        const inherited = inheritProfile(port, sceneApi.nodes())
        if (inherited) setProfile(inherited)
      },
      onShortcut: (event) => {
        if (isToolKey(event.key, 'smaller') || isToolKey(event.key, 'larger')) {
          event.preventDefault()
          const next = stepNominalRunSize(
            DUCT_DIAMETERS_M,
            profile.diameter,
            isToolKey(event.key, 'larger') ? 1 : -1,
          )
          if (next !== profile.diameter) {
            setProfile((current) => ({ ...current, diameter: next }))
            triggerSFX('sfx:grid-snap')
          }
        } else if (isToolKey(event.key, 'system')) {
          event.preventDefault()
          setProfile((current) => ({
            ...current,
            shape: current.shape === 'round' ? 'rect' : current.shape === 'rect' ? 'oval' : 'round',
          }))
          triggerSFX('sfx:grid-snap')
        } else if (isToolKey(event.key, 'hangers')) {
          event.preventDefault()
          useRunHangerMode.getState().toggle('duct-segment')
          triggerSFX('sfx:grid-snap')
        }
      },
    },
  )

  useEffect(() => {
    updateToolDefaults('duct-segment', initialProfile.current!)
  }, [])

  const { previewPlan } = run
  // Profile changes alter the centreline clearance even with a stationary pointer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the resolver reads the profile through a ref
  useEffect(() => {
    run.refreshCursor()
  }, [profile, run.refreshCursor])
  const ghostFittings = useMemo(() => previewPlan?.fittings ?? [], [previewPlan])

  useEffect(() => {
    usePathDraftPreview
      .getState()
      .setDraft(
        'duct-segment',
        run.start ? [run.start] : [],
        run.cursor,
        { ...profile, autoHangers, hangerStyle },
        ghostFittings,
      )
  }, [autoHangers, hangerStyle, ghostFittings, profile, run.cursor, run.start])
  useEffect(() => () => usePathDraftPreview.getState().clear('duct-segment'), [])
  useEffect(() => () => clearRunContinuation('duct-segment'), [])

  if (!activeLevelId) return null
  const extraParts =
    profile.shape === 'round'
      ? [{ key: 'diameter', prefix: 'Ø', value: profile.diameter }]
      : [
          { key: 'trunk-w', prefix: 'W', value: profile.width },
          { key: 'trunk-h', prefix: 'H', value: profile.height },
        ]

  return (
    <LevelOffsetGroup>
      <ConnectionFeedback
        detail={
          ghostFittings
            .filter((fitting) => ['reducer', 'transition'].includes(fitting.fittingType))
            .map((fitting) => {
              const size = (outlet: boolean) => {
                const shape = outlet
                  ? (fitting.outletShape ?? fitting.shape2)
                  : (fitting.inletShape ?? fitting.shape)
                return shape === 'round'
                  ? `Ø${Number(((outlet ? fitting.diameter2 : fitting.diameter) / 0.0254).toPrecision(12))} in`
                  : `${Number(((outlet ? fitting.width2 : fitting.width) / 0.0254).toPrecision(12))} × ${Number(((outlet ? fitting.height2 : fitting.height) / 0.0254).toPrecision(12))} in ${shape}`
              }
              const ports = getDuctFittingPorts(fitting)
              const length = new Vector3(...ports[0]!.position).distanceTo(
                new Vector3(...ports[1]!.position),
              )
              return `${size(false)} → ${size(true)} · ${length.toFixed(2)} m long`
            })
            .join('; ') || undefined
        }
        point={run.cursor}
        target={run.endConnection.port}
        screen={run.snapScreen ?? run.cursorScreen}
        error={
          run.cursorScreen ? (previewPlan?.validationMessage ?? run.validationMessage) : undefined
        }
        profile={{
          ...profile,
          system: String(settings?.system ?? ductSegmentDefinition.defaults().system),
        }}
      />
      <DistributionRunCursor
        verticalActive={run.verticalActive}
        cursor={run.cursor}
        cursorRef={cursorRef}
        directionMode={run.directionMode}
        routingMode={run.routingMode}
        extraParts={extraParts}
        lengthInput={run.lengthInput}
        onLengthInputChange={run.onLengthInputChange}
        onDirectionSelect={run.onDirectionSelect}
        validationMessage={previewPlan?.validationMessage ?? run.validationMessage}
        snapTarget={run.snapTarget}
        snapScreen={run.snapScreen}
        start={run.start}
        startDirection={run.startConnection.port?.direction ?? null}
        unit={unit}
      />
      {run.start && (
        <mesh layers={EDITOR_LAYER} position={run.start}>
          <sphereGeometry args={[0.07, 16, 12]} />
          <meshBasicMaterial color="#818cf8" depthTest={false} />
        </mesh>
      )}
      {previewPlan?.runs.map((duct, index) => (
        <DuctSegmentGhost duct={duct} key={index} />
      ))}
      {previewPlan?.runs.map((duct, index) => (
        <RunHangerPreview key={`hanger-${index}`} run={duct} levelId={activeLevelId} />
      ))}
      {ghostFittings.map((fitting) => (
        <FittingGhost fitting={fitting} key={fitting.id} />
      ))}
    </LevelOffsetGroup>
  )
}

export default DuctSegmentTool
