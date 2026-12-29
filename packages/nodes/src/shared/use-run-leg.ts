import {
  type AnyNode,
  generateId,
  placementEditChanges,
  withPortPlacementLinks,
} from '@pascal-app/core'
import { useRegistryToolContext } from '@pascal-app/editor'
import {
  collectScenePorts,
  type DistributionRunToolConfig,
  findNearestRunBody,
  type RunConnection,
  runDistanceSquared,
  useDistributionRunTool,
} from '@pascal-app/editor/distribution'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { isRunEndCapPort } from './automatic-run-end-cap'
import { type RunHangerTool, useRunHangerMode } from './run-hanger-mode'
import type { RunInput, RunPlan } from './run-leg'
import { updateToolDefaults } from './tool-options'

export function useRunHangers(
  kind: RunHangerTool,
  options: Record<string, unknown> | undefined,
  seed?: { autoHangers?: boolean; hangerStyle?: 'single' | 'double' },
) {
  const initial = useRef(Boolean(options?.autoHangers ?? seed?.autoHangers))
  const autoHangers = useRunHangerMode((state) => state.enabled[kind])
  const hangerStyle: 'single' | 'double' =
    (options?.hangerStyle ?? seed?.hangerStyle) === 'double' ? 'double' : 'single'
  useEffect(() => {
    const mode = useRunHangerMode.getState()
    mode.setEnabled(kind, initial.current)
    return () => {
      updateToolDefaults(kind, { autoHangers: useRunHangerMode.getState().enabled[kind] })
      mode.setEnabled(kind, false)
    }
  }, [kind])
  return { autoHangers, hangerStyle }
}

type Leg = Parameters<DistributionRunToolConfig['commit']>[0]

/** The existing pointer tool owns the draft. Only successful writes advance it. */
export function useRunLeg<O, R extends AnyNode, F extends AnyNode>(
  plan: (input: RunInput<O, F>) => RunPlan<R, F>,
  settings: O & Record<string, unknown>,
  seed: (RunConnection & { promotedFitting?: F }) | null,
  systems: readonly string[],
  radius: number,
  config: Pick<
    DistributionRunToolConfig,
    | 'toolName'
    | 'minimumSegmentLength'
    | 'resolveFreeEnd'
    | 'surfaceClearance'
    | 'inheritFromConnection'
    | 'onShortcut'
  >,
) {
  const { activeLevelId, sceneApi } = useRegistryToolContext()
  const ids = useRef(new Map<string, string>())
  const promotion = useRef(seed?.promotedFitting)
  const options = useShallow((value: typeof settings) => value)(settings)
  const propose = useCallback(
    (nodes: ReturnType<typeof sceneApi.nodes>, leg: Leg) =>
      plan({
        nodes,
        parentId: activeLevelId,
        options,
        id(kind, role) {
          const key = `${kind}/${role}`
          if (!ids.current.has(key)) ids.current.set(key, generateId(kind))
          return ids.current.get(key)!
        },
        promotion: promotion.current,
        start: { point: leg.start, ...leg.startConnection },
        sample: { point: leg.end, ...leg.endConnection },
        surface: leg.surfaceTarget,
      }),
    [activeLevelId, options, plan],
  )
  const { toolName } = config
  const levelId = activeLevelId ?? undefined
  const initial = seed?.port?.position ?? seed?.body?.point
  const run = useDistributionRunTool({
    ...config,
    active: !!activeLevelId,
    levelId: activeLevelId,
    routingMode:
      options.routingMode === 'horizontal' || options.routingMode === 'vertical'
        ? options.routingMode
        : 'surface',
    elevation: typeof options.elevation === 'number' ? options.elevation : 0,
    targetElevation: typeof options.targetElevation === 'number' ? options.targetElevation : 3,
    connectCrossings: options.crossingMode !== 'cross',
    initialStart: initial ? [...initial] : null,
    initialConnection: seed ? { port: seed.port, body: seed.body } : null,
    getPorts: () => {
      const nodes = sceneApi.nodes()
      return collectScenePorts({ systems, levelId }, nodes).filter(
        (port) => !isRunEndCapPort(port, nodes),
      )
    },
    findBody: (point) =>
      findNearestRunBody(point, radius, { kinds: [toolName], levelId }, sceneApi.nodes()),
    commit: (leg) => {
      if (!activeLevelId) return null
      const nodes = sceneApi.nodes()
      const { edit, next, fixedStart } = propose(nodes, leg)
      if (!edit) return null
      if (!sceneApi.applyChanges) throw new Error('Registry SceneApi must support atomic changes')
      sceneApi.applyChanges(withPortPlacementLinks(nodes, placementEditChanges(edit)))
      ids.current.clear()
      promotion.current = undefined
      if (fixedStart && options.routingMode === 'vertical')
        updateToolDefaults(toolName, { routingMode: 'horizontal' })
      return {
        nextStart: next?.point ?? null,
        nextConnection: { port: next?.port ?? null, body: null },
      }
    },
  })
  useEffect(() => {
    if (!run.start) {
      ids.current.clear()
      promotion.current = undefined
    }
  }, [run.start])
  const { start, cursor, startConnection, endConnection, surfaceTarget } = run
  const nodes = sceneApi.nodes()
  const previewPlan = useMemo(
    () =>
      activeLevelId && start && cursor && runDistanceSquared(start, cursor) >= 1e-8
        ? propose(nodes, { start, end: cursor, startConnection, endConnection, surfaceTarget })
        : null,
    [activeLevelId, start, cursor, startConnection, endConnection, surfaceTarget, nodes, propose],
  )
  return { ...run, previewPlan }
}
