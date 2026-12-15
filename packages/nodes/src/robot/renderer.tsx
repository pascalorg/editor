'use client'

import {
  type AnyNodeId,
  type RobotNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import {
  createDefaultMaterial,
  OVERLAY_LAYER,
  resolveSurfaceColor,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { Group, Material } from 'three'
import { releaseFromBatch } from '../shared/node-batch/release'
import { createRobotAppearance, type RobotAppearanceController } from './appearance'
import {
  redactRobotUrl,
  robotDescriptionsGeneration,
  subscribeRobotDescriptions,
} from './descriptions'
import { robotNodeExtent } from './extent'
import { publishRobotLoadStatus } from './host'
import { ROBOT_LOAD_DEADLINE_MS } from './limits'
import { holdRobotDescription } from './load'
import { buildRobotObject, drawnParts, type RobotObject } from './object'
import { robotPlacement } from './stored-placement'
import { untilAborted, withDeadline } from './transport'

type Drawn = { object: RobotObject; appearance: RobotAppearanceController }

const warned = new Set<string>()
function warnOnce(key: string, message: string) {
  if (warned.has(key)) return
  warned.add(key)
  console.warn(`[robot] ${message}`)
}

/**
 * The robot drawn from its description: resolved (the host first), read by `parseUrdf`, built once
 * per description by `buildRobotObject` and re-posed when its joint values change. While nothing is
 * drawable, or when the description cannot be had, a box stands in for it. `onSettled` hears
 * false at commit whenever a load starts (on mount, on each new description, and when the host's
 * resolver changes), before the load does, and true once that load has ended: loaded, failed,
 * refused, or past `ROBOT_LOAD_DEADLINE_MS`, one deadline for the whole load, past which whatever
 * is still pending is abandoned. A load replaced or taken down publishes nothing and aborts its
 * reads.
 */
export function RobotModel({
  ghost = false,
  node,
  onSettled,
}: {
  ghost?: boolean
  node: RobotNode
  onSettled?: (settled: boolean) => void
}) {
  const invalidate = useThree((state) => state.invalidate)
  const shading = useViewer((state) => state.shading)
  const textures = useViewer((state) => state.textures)
  const colorPreset = useViewer((state) => state.colorPreset)
  const sceneTheme = useViewer((state) => state.sceneTheme)
  const generation = useSyncExternalStore(
    subscribeRobotDescriptions,
    robotDescriptionsGeneration,
    robotDescriptionsGeneration,
  )
  const [drawn, setDrawn] = useState<Drawn | null>(null)
  // Whether the built tree draws anything yet: a robot of meshes only is empty until one arrives.
  const [drawable, setDrawable] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const jointValues = useRef(node.jointValues)
  jointValues.current = node.jointValues
  const settled = useRef(onSettled)
  settled.current = onSettled
  const nodeId = node.id
  const descriptionKey = JSON.stringify(node.description)
  // Counts loads: one that ends after the robot moved on to the next publishes nothing.
  const loads = useRef(0)

  // Pending is published at commit, before the load starts, so no frame reads the last load's end.
  useLayoutEffect(() => {
    void [descriptionKey, generation, ghost]
    loads.current++
    settled.current?.(false)
  }, [descriptionKey, generation, ghost])

  useEffect(() => {
    void generation
    const load = loads.current
    const reference = JSON.parse(descriptionKey ?? 'null') as RobotNode['description']
    const name = `${reference?.source}:${reference?.id}`
    const abandon = new AbortController()
    const deadline = withDeadline(
      abandon.signal,
      () =>
        new Error(
          `its load did not end within ${ROBOT_LOAD_DEADLINE_MS / 1000} s, and what had not arrived was abandoned`,
        ),
    )
    const hold = holdRobotDescription(reference)
    // Past the deadline the robot stops holding its description: a read nobody else holds stops.
    deadline.signal.addEventListener('abort', hold.release, { once: true })
    let current: Drawn | null = null
    setDrawn(null)
    setDrawable(false)
    setUnavailable(false)
    // A ghost is the tool's preview, not a robot in the project: it has no status to report.
    if (!ghost) publishRobotLoadStatus(nodeId, { state: 'loading' })
    let failure: 'empty' | 'unreadable' | null = null

    const draw = async () => {
      const { location, description } = await untilAborted(hold.loaded, deadline.signal)
      // Taken down while its description came: nothing is built that the cleanup has not seen.
      if (abandon.signal.aborted) return
      const appearance = createRobotAppearance({ ghost })
      let parts = 0
      const object = buildRobotObject(description, jointValues.current, {
        location: { url: location.url, packages: location.packages },
        signal: deadline.signal,
        onMesh: (loaded) => {
          appearance.adopt(loaded)
          parts += drawnParts(loaded)
          if (parts > 0) setDrawable(true)
          invalidate()
        },
      })
      appearance.adopt(object.root)
      parts += drawnParts(object.root)
      current = { object, appearance }
      setDrawn(current)
      setDrawable(parts > 0)
      await object.ready
      if (abandon.signal.aborted) return
      const missing = [
        ...object.unresolved.map(({ path, reason }) => `${redactRobotUrl(path)} (${reason})`),
        ...object.failed.map(({ url, reason }) => `${redactRobotUrl(url)} (${reason})`),
      ]
      if (deadline.signal.aborted) missing.push((deadline.signal.reason as Error).message)
      setDrawable(parts > 0)
      if (parts === 0) {
        failure = 'empty'
        setUnavailable(true)
        warnOnce(descriptionKey, `${name} has nothing to draw and is shown as a box`)
      }
      if (missing.length > 0)
        warnOnce(`${descriptionKey} meshes`, `${name} is missing meshes: ${missing.join('; ')}`)
    }

    draw()
      .catch((error: unknown) => {
        if (abandon.signal.aborted) return
        warnOnce(
          descriptionKey,
          `${name} is drawn as a box: ${error instanceof Error ? error.message : String(error)}`,
        )
        failure = 'unreadable'
        setUnavailable(true)
      })
      .finally(() => {
        const timedOut = deadline.signal.aborted && !abandon.signal.aborted
        deadline.done()
        if (abandon.signal.aborted || loads.current !== load) return
        if (!ghost)
          publishRobotLoadStatus(
            nodeId,
            timedOut
              ? { state: 'failed', reason: 'deadline' }
              : failure
                ? { state: 'failed', reason: failure }
                : { state: 'loaded' },
          )
        invalidate()
        settled.current?.(true)
      })

    return () => {
      abandon.abort()
      deadline.done()
      hold.release()
      if (!ghost) publishRobotLoadStatus(nodeId, null)
      // A batched copy holds this robot's geometry and materials: it lets go before they are freed.
      releaseFromBatch(nodeId)
      current?.appearance.dispose()
    }
  }, [descriptionKey, generation, ghost, invalidate, nodeId])

  useLayoutEffect(() => {
    if (!drawn) return
    drawn.object.pose(node.jointValues)
    invalidate()
  }, [drawn, node.jointValues, invalidate])

  useLayoutEffect(() => {
    if (!drawn) return
    // New materials replace the ones a batched copy draws with, which are then freed.
    releaseFromBatch(nodeId)
    drawn.appearance.apply({ shading, textures, colorPreset, sceneTheme })
    invalidate()
  }, [drawn, shading, textures, colorPreset, sceneTheme, invalidate, nodeId])

  return (
    <>
      {drawn && <primitive object={drawn.object.root} />}
      {!(drawn && drawable) && (
        <RobotPlaceholder ghost={ghost} node={node} unavailable={unavailable} />
      )}
    </>
  )
}

function RobotPlaceholder({
  ghost,
  node,
  unavailable,
}: {
  ghost: boolean
  node: RobotNode
  unavailable: boolean
}) {
  const colorPreset = useViewer((state) => state.colorPreset)
  const sceneTheme = useViewer((state) => state.sceneTheme)
  const { min, max } = robotNodeExtent(node)
  const material = useMemo(() => {
    const next = createDefaultMaterial(
      unavailable ? '#ef4444' : resolveSurfaceColor('furnishing', colorPreset, sceneTheme),
      1,
      'solid',
    )
    next.transparent = true
    next.opacity = unavailable ? 0.35 : 0.25
    next.depthWrite = !ghost
    return next
  }, [colorPreset, ghost, sceneTheme, unavailable])
  useEffect(() => () => material.dispose(), [material])
  return (
    <mesh
      layers={ghost ? OVERLAY_LAYER : undefined}
      position={[(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]}
      raycast={ghost ? () => {} : undefined}
    >
      <boxGeometry args={[max[0] - min[0], max[1] - min[1], max[2] - min[2]]} />
      <primitive attach="material" object={material as Material} />
    </mesh>
  )
}

const UPRIGHT: readonly [number, number] = [0, 0]

/**
 * How far a robot leans, as live state gives it (`tilt: [roll, pitch]`, radians, applied after
 * its yaw: roll about its length, pitch nose up): a body on a staircase, or one that has gone
 * over. It is never stored: a robot at rest in a project is upright.
 */
function robotTilt(override: unknown): readonly [number, number] {
  const tilt = (override as { tilt?: unknown } | undefined)?.tilt
  return Array.isArray(tilt) && Number.isFinite(tilt[0]) && Number.isFinite(tilt[1])
    ? (tilt as [number, number])
    : UPRIGHT
}

const RobotRenderer = ({ node }: { node: RobotNode }) => {
  const ref = useRef<Group>(null!)
  const override = useLiveNodeOverrides((state) => state.get(node.id as AnyNodeId))
  const effective = useMemo(
    () => (override ? ({ ...node, ...override } as RobotNode) : node),
    [node, override],
  )
  const liveTransform = useLiveTransforms((state) => state.get(node.id))
  const handlers = useNodeEvents(node, 'robot')
  useRegistry(node.id, 'robot', ref)
  // Published on the registered root for `batchable.settled`, with a dirty mark each time: the
  // floor-elevation system holds the mark while a load is under way, so scene-ready and bakes wait
  // for it as for an item's model, and settling lets the batch collect the robot as drawn.
  const onSettled = useCallback(
    (settled: boolean) => {
      // On a first mount the root is not attached yet; it starts pending (`userData` below).
      if (ref.current) ref.current.userData.robotSettled = settled
      useScene.getState().markDirty(node.id as AnyNodeId)
    },
    [node.id],
  )
  // Pending from the moment the root exists: a robot is settled only once a load has ended.
  const [userData] = useState(() => ({ robotSettled: false }))
  const placed = robotPlacement(effective)
  const tilt = robotTilt(override)

  return (
    <group
      {...handlers}
      position={liveTransform?.position ?? placed.position}
      ref={ref}
      rotation={[tilt[0], liveTransform?.rotation ?? placed.rotation, tilt[1], 'YXZ']}
      userData={userData}
      visible={effective.visible !== false}
    >
      <RobotModel node={effective} onSettled={onSettled} />
    </group>
  )
}

export default RobotRenderer

export const RobotPreview = ({ node }: { node: RobotNode }) => <RobotModel ghost node={node} />
