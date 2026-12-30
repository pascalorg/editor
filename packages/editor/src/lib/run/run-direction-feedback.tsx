'use client'

import { useThree } from '@react-three/fiber'
import { useMemo } from 'react'
import { OrthographicCamera, Quaternion, Vector3 } from 'three'
import { EDITOR_LAYER } from '../constants'
import { dot, less } from '../placement-scene'
import type { RunPoint } from './run-geometry'

export type RunDirectionMode = 'free' | 'angle' | 'snap' | 'vertical'

export type RunDirectionCandidate = {
  direction: RunPoint
  active: boolean
}

type RunVector = readonly [number, number, number]

const WORLD_DIRECTIONS: RunPoint[] = Array.from({ length: 24 }, (_, index) => {
  const angle = (index * Math.PI) / 12
  return [Math.cos(angle), 0, Math.sin(angle)]
})

function normalizedDirection(direction: RunVector): RunPoint | null {
  const length = Math.hypot(...direction)
  return length < 1e-6
    ? null
    : (direction.map((v) => (Math.abs(v / length) < 1e-12 ? 0 : v / length)) as RunPoint)
}
export function run3DDirectionCandidates(sourceDirection: RunVector): RunPoint[] {
  const source = normalizedDirection(sourceDirection)
  if (!source) return []
  const axis = new Vector3(...source)
  const lateral = axis
    .clone()
    .cross(Math.abs(source[1]) < 0.95 ? new Vector3(0, 1, 0) : new Vector3(1, 0, 0))
    .normalize()
  const upright = lateral.clone().cross(axis)
  const candidates: RunPoint[] = [source]
  for (const perpendicular of [upright, lateral]) {
    for (const sign of [1, -1] as const) {
      // Preserve the order in which Tab visits square, diagonal and intermediate turns.
      for (const increment of [6, 3, 1, 2, 4, 5]) {
        const radians = (increment * Math.PI) / 12
        const turned = axis
          .clone()
          .multiplyScalar(Math.cos(radians))
          .addScaledVector(perpendicular, sign * Math.sin(radians))
        candidates.push(normalizedDirection(turned.toArray())!)
      }
    }
  }
  return candidates
}

export function runHorizontalDirectionCandidates(sourceDirection: RunVector | null): RunPoint[] {
  if (!sourceDirection || Math.hypot(sourceDirection[0], sourceDirection[2]) < 1e-6)
    return WORLD_DIRECTIONS
  const angle = Math.atan2(sourceDirection[2], sourceDirection[0])
  return Array.from({ length: 13 }, (_, i) => {
    const heading = angle + ((i - 6) * Math.PI) / 12
    return [Math.cos(heading), 0, Math.sin(heading)]
  })
}

/**
 * What a ray alone may choose away from a wall: level directions, and straight on from a collar or
 * a riser that points up or down. A climbing direction crosses the floor on screen, so it takes a
 * pointer that is on its guide (`onScreenGuide`).
 */
export function runPointedDirectionCandidates(sourceDirection: RunVector | null): RunPoint[] {
  const source = sourceDirection && normalizedDirection(sourceDirection)
  const level = runHorizontalDirectionCandidates(source)
  return source && Math.abs(source[1]) > 0.95 ? [source, ...level] : level
}

export function resolveRunDirectionCandidates(
  start: RunPoint,
  cursor: RunPoint,
  sourceDirection: RunVector | null,
  mode: RunDirectionMode,
): RunDirectionCandidate[] {
  const delta = less(cursor, start)
  if (mode === 'vertical') {
    const activeSign = delta[1] < 0 ? -1 : 1
    return ([1, -1] as const).map((sign) => ({
      direction: [0, sign, 0],
      active: sign === activeSign,
    }))
  }

  const directions = sourceDirection
    ? run3DDirectionCandidates(sourceDirection)
    : runHorizontalDirectionCandidates(null)
  const scores = directions.map((direction) => dot(direction, delta))
  const activeIndex =
    mode === 'angle' && Math.hypot(...delta) > 1e-6 ? scores.indexOf(Math.max(...scores)) : -1
  return directions.map((direction, index) => ({ direction, active: index === activeIndex }))
}

export function RunDirectionFeedback({
  start,
  cursor,
  sourceDirection,
  mode,
  snapped,
  onDirectionSelect,
}: {
  start: RunPoint
  cursor: RunPoint
  sourceDirection: RunVector | null
  mode: RunDirectionMode
  snapped: boolean
  onDirectionSelect?: (direction: RunPoint) => void
}) {
  const candidates = useMemo(
    () => resolveRunDirectionCandidates(start, cursor, sourceDirection, mode),
    [cursor, mode, sourceDirection, start],
  )
  const delta = less(cursor, start)
  const distance = Math.hypot(...delta)
  const candidateLength = Math.min(1.8, Math.max(0.7, distance * 0.7))
  const { camera } = useThree()
  const zoomScale = camera instanceof OrthographicCamera ? 1 / camera.zoom : 1
  const ray = (
    { direction, active }: RunDirectionCandidate,
    length: number,
    key = direction.join(':'),
  ) => {
    const rotation = new Quaternion().setFromUnitVectors(
      new Vector3(0, 1, 0),
      new Vector3(...direction).normalize(),
    )
    const radius = (active ? 0.012 : 0.006) * zoomScale
    const arrowLength = (active ? 0.1 : 0.07) * zoomScale
    const arrowRadius = (active ? 0.04 : 0.025) * zoomScale
    const shared = { layers: EDITOR_LAYER, renderOrder: active ? 4 : 2 }
    const material = (
      <meshBasicMaterial
        color={active && snapped ? '#22c55e' : '#818cf8'}
        depthTest={false}
        depthWrite={false}
        opacity={active ? 0.9 : 0.18}
        transparent
      />
    )
    return (
      <group
        key={key}
        position={[start[0], start[1] + 0.015, start[2]]}
        quaternion={rotation}
        onPointerDown={(event) => {
          if (!onDirectionSelect) return
          event.stopPropagation()
          event.nativeEvent.stopImmediatePropagation()
          onDirectionSelect([...direction])
        }}
      >
        <mesh {...shared} position-y={length / 2} scale={[radius, length, radius]}>
          <cylinderGeometry args={[1, 1, 1, 8]} />
          {material}
        </mesh>
        <mesh {...shared} position-y={length} scale={[arrowRadius, arrowLength, arrowRadius]}>
          <coneGeometry args={[1, 1, 10]} />
          {material}
        </mesh>
      </group>
    )
  }
  return (
    <group>
      {candidates.map((candidate) =>
        ray(candidate, candidate.active ? Math.max(candidateLength, distance) : candidateLength),
      )}
      {distance > 0.01 &&
        mode !== 'angle' &&
        mode !== 'vertical' &&
        ray({ direction: normalizedDirection(delta)!, active: true }, distance, 'cursor')}
    </group>
  )
}
